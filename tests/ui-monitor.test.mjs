import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { demoSnapshot } from "../fixtures/demo.ts";
import { matchesReviewVisibility } from "../src/azure/reviews.ts";
import { reviewBadges } from "../src/review-votes.ts";
import { configure } from "../src/config.ts";
import { pipelineActivityVersion } from "../src/pipeline-state.ts";
import { acknowledgeNewReviews, expireNewReviews, readCachedSnapshot, refresh, Store } from "../src/monitor.ts";
import { load, hookState } from "./helpers/ui-harness.mjs";

async function monitorHarness({
  mode = "view",
  cached,
  refresh,
  notify = async () => {},
  demo,
  acknowledge = async () => ({}),
  open = async () => {},
  failure = async () => {},
  clock = Date.now,
} = {}) {
  const hooks = hookState();
  const effects = [];
  const timers = [];
  let execute;
  const { useMonitor } = await load(
    "hooks/use-monitor.ts",
    {
      "@raycast/api": {
        environment: { isDevelopment: Boolean(demo), supportPath: "/synthetic-monitor" },
        getPreferenceValues: () => ({ organization: "example" }),
        open,
      },
      "@raycast/utils": {
        showFailureToast: failure,
        usePromise: (fn, args, options) => {
          execute = async () => {
            const result = await fn(...args);
            options.onData(result);
            return result;
          };
          return { isLoading: true, revalidate: () => execute() };
        },
      },
      react: {
        useState: hooks.useState,
        useRef: hooks.useRef,
        useCallback: (fn) => fn,
        useEffect: (fn) => effects.push(fn),
      },
      "../demo.ts": { demoSnapshot: demo },
      "../monitor.ts": {
        readCachedSnapshot: () => ({ snapshot: cached }),
        refresh,
        acknowledgeNewReviews: acknowledge,
        expireNewReviews: (snapshot) => expireNewReviews(snapshot, clock()),
      },
      "../refresh-feedback.ts": { notify },
    },
    {
      Date: class extends Date {
        static now = clock;
      },
      setTimeout: (callback, delay) => timers.push({ callback, delay }),
      clearTimeout: () => {},
    },
  );
  return {
    render() {
      hooks.reset();
      return useMonitor(mode);
    },
    execute: () => execute(),
    effects,
    timers,
  };
}

test("opening the menu during background sync reuses that sync after acknowledging NEW badges", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "azure-devops-menu-overlap-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const prefs = { platform: "services", organization: "test", project: "Test Project", pat: "synthetic-pat" };
  const snapshot = {
    updated: Date.now() - 1_000,
    rows: [],
    notes: [],
    reviews: [{ key: "repo:2", requiredChecks: "unavailable" }],
    newReviewKeys: ["repo:2"],
    approvals: "available",
    environments: "available",
    release: "unavailable",
    approvalQueueVersion: 2,
    activityVersion: pipelineActivityVersion,
    projectUrl: "https://example.test",
  };
  const store = new Store(folder);
  const tag = store.authTag(configure(prefs).snapshotScope, prefs.pat);
  const save = (snapshot) =>
    store.save("synthetic-scope", tag, { snapshot, releaseProbe: 0, includesApprovedReviews: true });
  save(snapshot);
  store.begin();
  let networkCalls = 0;
  const acknowledging = Promise.withResolvers();
  const harness = await monitorHarness({
    mode: "menu",
    cached: snapshot,
    acknowledge: (...args) => {
      acknowledging.resolve();
      return acknowledgeNewReviews(folder, prefs, args[2]);
    },
    refresh: (_folder, _prefs, scheduled, options) =>
      refresh(folder, prefs, scheduled, {
        ...options,
        fetch: async () => {
          networkCalls++;
          throw new Error("Unexpected duplicate network request");
        },
      }),
  });
  harness.render();
  const opening = harness.execute();
  await acknowledging.promise;
  const completed = { ...snapshot, updated: Date.now() };
  try {
    save(completed);
    store.finish(true);
  } finally {
    store.close();
  }
  const result = await opening;
  assert.equal(networkCalls, 0);
  assert.equal(result.problem, undefined);
  assert.equal(result.snapshot.updated, completed.updated);
  assert.deepEqual(result.snapshot.newReviewKeys, ["repo:2"]);
  const saved = readCachedSnapshot(folder, prefs).snapshot;
  assert.ok(saved.newReviewExpires["repo:2"] >= completed.updated + 300_000);
});

test("shared async hook preserves cached menu data and background versus manual scheduling", async () => {
  const cached = { updated: 1 };
  const snapshot = { updated: 2 };
  const calls = [];
  const harness = await monitorHarness({
    mode: "background",
    cached,
    refresh: async (_folder, _prefs, scheduled, options) => {
      calls.push({ scheduled, reuse: options.reuseOverlappingRefresh });
      return { snapshot };
    },
  });
  assert.equal(harness.render().snapshot, cached);
  await harness.execute();
  assert.equal(harness.render().snapshot, snapshot);
  await harness.render().run();
  assert.deepEqual(calls, [
    { scheduled: true, reuse: true },
    { scheduled: false, reuse: true },
  ]);
});

test("views retain progressive cached results and do not start a second concurrent refresh", async () => {
  const cached = { updated: 1 };
  const snapshot = { updated: 2 };
  let finish;
  let calls = 0;
  const harness = await monitorHarness({
    refresh: (_folder, _prefs, scheduled, options) => {
      calls++;
      assert.equal(scheduled, false);
      assert.equal(options.reuseOverlappingRefresh, false);
      options.onCached(cached);
      return new Promise((resolve) => (finish = resolve));
    },
  });
  assert.equal(harness.render().snapshot, undefined);
  const pending = harness.execute();
  assert.equal(harness.render().snapshot, cached);
  assert.equal(harness.render().run(), undefined);
  assert.equal(calls, 1);
  finish({ snapshot });
  await pending;
  assert.equal(harness.render().snapshot, snapshot);
});

test("refresh results can revoke cached data and notification failures keep successful snapshots", async () => {
  let result = { problem: "Credential rejected" };
  const harness = await monitorHarness({
    mode: "menu",
    cached: { updated: 1 },
    refresh: async () => result,
    notify: async (_events, mode) => {
      assert.equal(mode, "menu");
      throw new Error("Notification unavailable");
    },
  });
  assert.ok(harness.render().snapshot);
  await harness.execute();
  assert.equal(harness.render().snapshot, undefined);
  assert.equal(harness.render().problem, "Credential rejected");
  result = { snapshot: { updated: 2 }, events: [{ kind: "direct" }] };
  await harness.render().run();
  assert.equal(harness.render().snapshot.updated, 2);
  assert.match(harness.render().problem, /could not display the event notification/u);
});

test("isolated demo never refreshes Azure DevOps or sends notifications", async () => {
  const demo = demoSnapshot;
  const harness = await monitorHarness({
    demo,
    refresh: () => assert.fail("Demo must not access Azure DevOps"),
    notify: () => assert.fail("Demo must not notify"),
  });
  harness.render();
  await harness.execute();
  assert.equal(harness.render().snapshot, demo);
  const newReview = demo.reviews.find((pr) => demo.newReviewKeys.includes(pr.key));
  assert.ok(matchesReviewVisibility(newReview, {}));
  assert.deepEqual(
    reviewBadges(newReview, true).map((badge) => badge.label),
    ["New pull request", "No Vote", "Approved", "Approved With Suggestions", "Required checks failed"],
  );
});

test("only opening the menu observes badges, including PRs discovered by that refresh", async () => {
  for (const mode of ["view", "menu", "background"]) {
    let observed = 0;
    const snapshot = { updated: 1, newReviewKeys: ["pr"] };
    const harness = await monitorHarness({
      mode,
      cached: snapshot,
      acknowledge: async () => {
        observed++;
        return { snapshot };
      },
      refresh: async (_folder, _prefs, _scheduled, options) => {
        assert.equal(options.observeNewReviews, mode === "menu");
        assert.equal(typeof options.reuseOverlappingRefreshSince, mode === "menu" ? "number" : "undefined");
        return { snapshot };
      },
    });
    harness.render();
    await harness.execute();
    assert.equal(observed, mode === "menu" ? 1 : 0);
  }
});

test("opening a PR clears NEW immediately, survives in-flight results, and persists the acknowledgement", async () => {
  const snapshot = { updated: 1, newReviewKeys: ["pr", "other"] };
  let save;
  const saved = new Promise((resolve) => (save = resolve));
  const opened = [];
  const harness = await monitorHarness({
    mode: "background",
    cached: snapshot,
    open: async (url) => opened.push(url),
    acknowledge: async (_folder, _prefs, key) => {
      assert.equal(key, "pr");
      await saved;
      return {};
    },
    refresh: async () => ({ snapshot }),
  });
  const opening = harness.render().openReview({ key: "pr", url: "https://example.test/pr" });
  await setImmediate();
  assert.deepEqual(opened, ["https://example.test/pr"]);
  assert.deepEqual(harness.render().snapshot.newReviewKeys, ["other"]);
  await harness.execute();
  assert.deepEqual(harness.render().snapshot.newReviewKeys, ["other"]);
  save();
  await opening;
});

test("a failed browser open preserves NEW and badge-save failures are reported", async () => {
  const snapshot = { updated: 1, newReviewKeys: ["pr"] };
  const failures = [];
  let rejectOpen = true;
  const harness = await monitorHarness({
    mode: "background",
    cached: snapshot,
    open: async () => {
      if (rejectOpen) throw new Error("Browser unavailable");
    },
    acknowledge: async () => ({ problem: "State is busy" }),
    failure: async (_error, options) => failures.push(options.title),
  });
  await harness.render().openReview({ key: "pr", url: "https://example.test/pr" });
  assert.deepEqual(harness.render().snapshot.newReviewKeys, ["pr"]);
  rejectOpen = false;
  await harness.render().openReview({ key: "pr", url: "https://example.test/pr" });
  assert.deepEqual(failures, ["Could Not Open Pull Request", "Could Not Save NEW Badge"]);
});

test("visible badges expire on a timer without a refresh and background runs do not keep a timer", async () => {
  let time = 1_000;
  const snapshot = { updated: 1, newReviewKeys: ["pr"], newReviewExpires: { pr: 301_000 } };
  for (const mode of ["menu", "background"]) {
    time = 1_000;
    const harness = await monitorHarness({ mode, cached: snapshot, clock: () => time });
    harness.render();
    for (const effect of harness.effects) effect();
    if (mode === "background") {
      assert.equal(harness.timers.length, 0);
    } else {
      assert.equal(harness.timers[0].delay, 300_000);
      time = 301_000;
      harness.timers[0].callback();
      assert.equal(harness.render().snapshot.newReviewKeys, undefined);
    }
  }
});
