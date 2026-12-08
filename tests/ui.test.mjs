import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";
import { demoSnapshot } from "../fixtures/demo.ts";
import { groupReviewsByRepository, matchesReviewVisibility } from "../src/azure/reviews.ts";
import { newReviewBadge, reviewBadges } from "../src/review-votes.ts";
import { configure } from "../src/config.ts";
import { acknowledgeNewReviews, expireNewReviews, readCachedSnapshot, refresh, Store } from "../src/monitor.ts";

const require = createRequire(import.meta.url);
async function load(path, stubs, globals = {}) {
  const source = await readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports,
    ...globals,
    require: (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      if (name === "react/jsx-runtime") return require(name);
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return exports;
}

test("event alerts use a toast in views and HUDs outside views", async () => {
  const calls = [];
  const { notify } = await load("refresh-feedback.ts", {
    "@raycast/api": {
      Toast: { Style: { Success: "success" } },
      showToast: async (options) => calls.push({ kind: "toast", ...options }),
      showHUD: async (title) => calls.push({ kind: "hud", title }),
    },
  });
  const events = [{ kind: "direct" }, { kind: "direct" }, { kind: "approval" }];
  for (const mode of ["view", "menu", "background"]) await notify(events, mode);
  assert.deepEqual(calls, [
    { kind: "toast", style: "success", title: "Azure DevOps", message: "2 direct review, 1 approval" },
    { kind: "hud", title: "Azure DevOps: 2 direct review, 1 approval" },
    { kind: "hud", title: "Azure DevOps: 2 direct review, 1 approval" },
  ]);
});

test("pipeline alerts include every pipeline/run name and actual status in both toasts and HUDs", async () => {
  const calls = [];
  const { notify } = await load("refresh-feedback.ts", {
    "@raycast/api": {
      Toast: { Style: { Success: "success" } },
      showToast: async (options) => calls.push(options.message),
      showHUD: async (title) => calls.push(title),
    },
  });
  const events = [
    { kind: "failed", detail: "Deploy #42 (Partially Succeeded)" },
    { kind: "failed", detail: "Build #7 (Failed)" },
    { kind: "approval", detail: "Release: Release-2 / Production (Approval Requested)" },
    { kind: "direct" },
  ];
  const summary =
    "2 failure: Deploy #42 (Partially Succeeded); Build #7 (Failed), 1 approval: Release: Release-2 / Production (Approval Requested), 1 direct review";
  for (const mode of ["view", "menu", "background"]) await notify(events, mode);
  assert.deepEqual(calls, [summary, `Azure DevOps: ${summary}`, `Azure DevOps: ${summary}`]);
  const privacy = await readFile(new URL("../PRIVACY.md", import.meta.url), "utf8");
  assert.match(privacy, /pipeline alerts also include pipeline\/run names and status, but not links/u);
  assert.doesNotMatch(privacy, /not names or links/u);
});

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
  const cells = [];
  const effects = [];
  const timers = [];
  let cursor = 0;
  let execute;
  const { useMonitor } = await load(
    "ui.tsx",
    {
      "@raycast/api": {
        Cache: class {},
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
        useState: (initial) => {
          const index = cursor++;
          if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
          return [cells[index], (value) => (cells[index] = typeof value === "function" ? value(cells[index]) : value)];
        },
        useRef: (initial) => {
          const index = cursor++;
          cells[index] ??= { current: initial };
          return cells[index];
        },
        useCallback: (fn) => fn,
        useEffect: (fn) => effects.push(fn),
      },
      "./azure/pipelines.ts": {},
      "./azure/reviews.ts": {},
      "./demo.ts": { demoSnapshot: demo },
      "./monitor.ts": {
        readCachedSnapshot: () => ({ snapshot: cached }),
        refresh,
        acknowledgeNewReviews: acknowledge,
        expireNewReviews: (snapshot) => expireNewReviews(snapshot, clock()),
      },
      "./refresh-feedback.ts": { notify },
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
      cursor = 0;
      return useMonitor(mode);
    },
    execute: () => execute(),
    effects,
    timers,
  };
}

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
    ["New pull request", "No Vote", "Required checks failed"],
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

test("both menu browse actions report disabled-command launch failures", async () => {
  const launches = [];
  const failures = [];
  const error = new Error("Command is disabled");
  const menu = Object.assign(() => {}, { Section: "section", Item: "item", Submenu: "submenu" });
  const { default: MenuBar } = await load("menu-bar.tsx", {
    "@raycast/api": {
      environment: { launchType: "user" },
      LaunchType: { Background: "background", UserInitiated: "user" },
      Icon: {},
      MenuBarExtra: menu,
      launchCommand: async (options) => {
        launches.push(options.name);
        throw error;
      },
    },
    "@raycast/utils": {
      showFailureToast: async (failure, options) => failures.push({ error: failure, title: options.title }),
    },
    "./azure/pipelines.ts": {},
    "./azure/reviews.ts": {},
    "./review-votes.ts": {},
    "./ui.tsx": {
      useMonitor: () => ({}),
      useReviewVisibility: () => ({ toggles: [] }),
    },
  });
  const items = MenuBar().props.children[0].props.children;
  await items.find((item) => item?.props?.title === "Browse Pull Requests").props.onAction();
  await items.find((item) => item?.props?.title === "Browse Pipelines").props.onAction();
  assert.deepEqual(launches, ["pull-requests", "pipelines"]);
  assert.deepEqual(failures, [
    { error, title: "Could Not Open Pull Requests" },
    { error, title: "Could Not Open Pipelines" },
  ]);
});

test("the menu marks repositories with visible new PRs and only the new PRs in each submenu", async () => {
  const opened = [];
  const menu = Object.assign(() => {}, { Section: "section", Item: "item", Submenu: "submenu" });
  const review = (key, title, repository, draft = false) => ({
    key,
    title,
    repository,
    repositoryId: repository,
    draft,
    assignments: [],
  });
  const snapshot = {
    updated: 1,
    rows: [],
    notes: [],
    reviews: [
      review("new", "New PR", "Alpha"),
      review("existing", "Existing PR", "Alpha"),
      review("hidden", "Draft PR", "Beta", true),
      review("other", "Other PR", "Beta"),
    ],
    newReviewKeys: ["new", "hidden"],
  };
  const { default: MenuBar } = await load("menu-bar.tsx", {
    "@raycast/api": {
      environment: { launchType: "user" },
      LaunchType: { Background: "background" },
      Icon: {},
      MenuBarExtra: menu,
    },
    "@raycast/utils": {},
    "./azure/pipelines.ts": {},
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { newReviewBadge, reviewBadges },
    "./ui.tsx": {
      useMonitor: () => ({ snapshot, openReview: async (pr) => opened.push(pr.key) }),
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
    },
  });
  const repositories = MenuBar().props.children[1].props.children[1].props.children;
  assert.deepEqual(
    Array.from(repositories, (repo) => repo.props.title),
    [`Alpha (2) ${newReviewBadge.icon}`, "Beta (1)"],
  );
  assert.deepEqual(
    Array.from(repositories[0].props.children, (pr) => pr.props.title),
    [`New PR ${newReviewBadge.icon}`, "Existing PR"],
  );
  assert.equal(repositories[0].props.children[0].props.tooltip, newReviewBadge.label);
  await repositories[0].props.children[0].props.onAction();
  assert.deepEqual(opened, ["new"]);
});

test("the PR list clears NEW after the built-in browser action opens the PR", async () => {
  const pr = { key: "pr", title: "PR", repository: "Repo", repositoryId: "repo", assignments: [{ vote: 0 }] };
  const opened = [];
  const list = Object.assign(() => {}, { EmptyView: "empty", Section: "section", Item: "item" });
  const { default: PullRequests } = await load("pull-requests.tsx", {
    "@raycast/api": { Action: { OpenInBrowser: "browser" }, ActionPanel: "actions", Icon: {}, List: list },
    react: { useEffect: () => {}, useRef: () => ({}), useState: () => ["", () => {}] },
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { reviewBadges, voteState: () => ({}) },
    "./ui.tsx": {
      useFilters: () => ({ filters: {}, change: () => {} }),
      useMonitor: () => ({
        snapshot: { reviews: [pr], newReviewKeys: ["pr"], notes: [] },
        markReviewOpened: async (key) => opened.push(key),
      }),
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
      distinct: (values) => [...new Set(values)],
      matchesAge: () => true,
      matchesSearch: () => true,
      reviewLabel: () => "",
      branchName: () => "",
    },
  });
  const section = PullRequests().props.children[3][0];
  const action = section.props.children[0].props.actions.props.children[0];
  assert.equal(action.props.title, "Review in Azure DevOps");
  assert.equal(action.type, "browser");
  action.props.onOpen();
  assert.deepEqual(opened, ["pr"]);
});
