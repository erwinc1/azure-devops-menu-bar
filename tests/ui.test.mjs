import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";
import { z } from "zod";
import { demoSnapshot } from "../fixtures/demo.ts";
import { groupReviewsByRepository, matchesReviewVisibility, normalizeId } from "../src/azure/reviews.ts";
import * as pipelineData from "../src/azure/pipelines.ts";
import { newReviewBadge, reviewBadges } from "../src/review-votes.ts";
import { configure, digest, UserError } from "../src/config.ts";
import { acknowledgeNewReviews, expireNewReviews, readCachedSnapshot, refresh, Store } from "../src/monitor.ts";

const require = createRequire(import.meta.url);
const noFavorites = () => ({ favorites: [], loading: false });
const pipelineVisibility = () => ({
  includeApproved: true,
  toggle: { key: "approved-pipelines", title: "Hide Pipelines I Approved", onAction: () => {} },
});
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
    activityVersion: 1,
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
      "./config.ts": { configure, digest, UserError },
      zod: { z },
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
    "./azure/pipelines.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": {},
    "./ui.tsx": {
      useMonitor: () => ({}),
      useReviewVisibility: () => ({ toggles: [] }),
      usePipelineVisibility: pipelineVisibility,
      useFavoriteRepositories: noFavorites,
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
    "./azure/pipelines.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { newReviewBadge, reviewBadges },
    "./ui.tsx": {
      useMonitor: () => ({ snapshot, openReview: async (pr) => opened.push(pr.key) }),
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
      usePipelineVisibility: pipelineVisibility,
      useFavoriteRepositories: noFavorites,
    },
  });
  const repositories = MenuBar().props.children[2].props.children[1];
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

test("the PR list opens without an automatic repository filter and clears NEW after opening a PR", async () => {
  const pr = { key: "pr", title: "PR", repository: "Repo", repositoryId: "repo", assignments: [{ vote: 0 }] };
  const opened = [];
  const list = Object.assign(() => {}, { EmptyView: "empty", Section: "section", Item: "item" });
  const { default: PullRequests } = await load("pull-requests.tsx", {
    "@raycast/api": {
      Action: { OpenInBrowser: "browser" },
      ActionPanel: "actions",
      Icon: {},
      List: list,
      getPreferenceValues: () => assert.fail("PR browsing must not read the removed repository preference"),
    },
    react: { useEffect: (effect) => effect(), useRef: () => ({}), useState: () => ["", () => {}] },
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { reviewBadges, voteState: () => ({}) },
    "./favorite-repositories.tsx": { __esModule: true, default: "favorites" },
    "./ui.tsx": {
      useFilters: () => ({ filters: {}, change: () => {} }),
      useMonitor: () => ({
        snapshot: { reviews: [pr], newReviewKeys: ["pr"], notes: [] },
        markReviewOpened: async (key) => opened.push(key),
      }),
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
      useFavoriteRepositories: () => ({ favorites: ["repo"] }),
      distinct: (values) => [...new Set(values)],
      matchesAge: () => true,
      matchesSearch: () => true,
      reviewLabel: () => "",
      branchName: () => "",
    },
  });
  const command = PullRequests({});
  const section = command.type(command.props).props.children.find(Array.isArray)[0];
  assert.equal(section.props.title, "⭐ Repo");
  assert.equal(section.props.children[0].props.title, "PR");
  const action = section.props.children[0].props.actions.props.children[0];
  assert.equal(action.props.title, "Review in Azure DevOps");
  assert.equal(action.type, "browser");
  action.props.onOpen();
  assert.deepEqual(opened, ["pr"]);
});

async function displayHarness({
  cache = new Map(),
  storage = new Map(),
  demo,
  isDevelopment = Boolean(demo),
  prefs = { platform: "services", organization: "test", project: "Main", pat: "synthetic-pat" },
  save = async (key, value) => storage.set(key, value),
} = {}) {
  const cells = [];
  const pending = new Set();
  const failures = [];
  let cursor = 0;
  const useState = (initial) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
    return [
      cells[index],
      (value) => {
        cells[index] = typeof value === "function" ? value(cells[index]) : value;
      },
    ];
  };
  const useRef = (initial) => {
    const index = cursor++;
    cells[index] ??= { current: initial };
    return cells[index];
  };
  const ui = await load("ui.tsx", {
    "@raycast/api": {
      environment: { isDevelopment },
      Cache: class {
        get(key) {
          return cache.get(key);
        }
        set(key, value) {
          cache.set(key, value);
        }
      },
      LocalStorage: { getItem: async (key) => storage.get(key), setItem: save },
      getPreferenceValues: () => prefs,
      Icon: {
        Clock: "clock",
        List: "list",
        CheckCircle: "success",
        ExclamationMark: "warning",
        XMarkCircle: "canceled",
      },
    },
    "@raycast/utils": {
      showFailureToast: async (error, options) => failures.push({ error, ...options }),
      usePromise: (fn, _args, options) => {
        const index = cursor++;
        const initial = !(index in cells);
        const state = (cells[index] ??= {});
        const revalidate = () => {
          state.isLoading = true;
          const task = (async () => {
            try {
              state.data = await fn();
              state.error = undefined;
            } catch (error) {
              state.error = error;
              options?.onError?.(error);
            } finally {
              state.isLoading = false;
            }
          })();
          pending.add(task);
          task.finally(() => pending.delete(task));
          return task;
        };
        if (initial) revalidate();
        return { ...state, revalidate };
      },
    },
    react: { useState, useRef, useCallback: (fn) => fn, useEffect: () => {} },
    "./azure/pipelines.ts": pipelineData,
    "./azure/reviews.ts": { normalizeId },
    "./config.ts": { configure, digest, UserError },
    "./demo.ts": { demoSnapshot: demo },
    "./monitor.ts": {},
    "./refresh-feedback.ts": {},
    zod: { z },
  });
  return {
    ui,
    cache,
    storage,
    failures,
    render(fn) {
      cursor = 0;
      return fn(ui);
    },
    async settle() {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}

test("the isolated demo defaults to a favorited repository without changing production or saved choices", async () => {
  const demo = { reviews: [{ repositoryId: "Relay" }] };
  const harness = await displayHarness({ demo });
  const render = () => harness.render((ui) => ui.useFavoriteRepositories());
  render();
  await harness.settle();
  assert.deepEqual(Array.from(render().favorites), ["relay"]);
  await render().toggle("relay");
  assert.deepEqual(Array.from(render().favorites), []);
  const reopened = await displayHarness({ demo, storage: harness.storage });
  reopened.render((ui) => ui.useFavoriteRepositories());
  await reopened.settle();
  assert.deepEqual(Array.from(reopened.render((ui) => ui.useFavoriteRepositories()).favorites), []);
  for (const options of [{ demo, isDevelopment: false }, { isDevelopment: true }]) {
    const ordinary = await displayHarness(options);
    ordinary.render((ui) => ui.useFavoriteRepositories());
    await ordinary.settle();
    assert.deepEqual(Array.from(ordinary.render((ui) => ui.useFavoriteRepositories()).favorites), []);
  }
});

test("both approved Filters default on once, ignore the legacy PR choice, and preserve independent later choices", async () => {
  const cache = new Map([
    ["include-approved-pull-requests", "false"],
    ["include-draft-pull-requests", "true"],
    ["hide-failed-required-checks", "true"],
  ]);
  const harness = await displayHarness({ cache });
  const render = () =>
    harness.render((ui) => ({
      reviews: ui.useReviewVisibility(),
      pipelines: ui.usePipelineVisibility(),
    }));
  let state = render();
  assert.equal(state.reviews.visibility.includeApproved, true);
  assert.equal(state.reviews.visibility.includeDrafts, true);
  assert.equal(state.reviews.visibility.hideFailedChecks, true);
  assert.equal(
    state.reviews.toggles.find((toggle) => toggle.key === "includeApproved").title,
    "Hide Pull Requests I Approved",
  );
  assert.equal(state.pipelines.toggle.title, "Hide Pipelines I Approved");
  state.reviews.toggles.find((toggle) => toggle.key === "includeApproved").onAction();
  state = render();
  assert.equal(state.reviews.visibility.includeApproved, false);
  assert.equal(state.pipelines.includeApproved, true);
  assert.equal(
    state.reviews.toggles.find((toggle) => toggle.key === "includeApproved").title,
    "Show Pull Requests I Approved",
  );
  state.pipelines.toggle.onAction();
  state = render();
  assert.equal(state.pipelines.toggle.title, "Show Pipelines I Approved");
  const reopened = await displayHarness({ cache });
  const saved = reopened.render((ui) => ({ reviews: ui.useReviewVisibility(), pipelines: ui.usePipelineVisibility() }));
  assert.equal(saved.reviews.visibility.includeApproved, false);
  assert.equal(saved.pipelines.includeApproved, false);
  assert.equal(saved.reviews.visibility.includeDrafts, true);
  assert.equal(cache.get("include-approved-pull-requests"), "false");
});

test("favorites serialize rapid toggles, persist IDs independently of project changes, and recover from failed saves", async () => {
  const storage = new Map();
  let concurrent = 0;
  let maximum = 0;
  let fail = false;
  const harness = await displayHarness({
    storage,
    save: async (key, value) => {
      maximum = Math.max(maximum, ++concurrent);
      try {
        await setImmediate();
        if (fail) throw new Error("Write failed");
        storage.set(key, value);
      } finally {
        concurrent--;
      }
    },
  });
  const render = () => harness.render((ui) => ui.useFavoriteRepositories());
  assert.equal(render().ready, false);
  await harness.settle();
  let state = render();
  assert.equal(state.ready, true);
  await Promise.all([state.toggle("{A}"), state.toggle("B"), state.toggle("a")]);
  state = render();
  assert.deepEqual(Array.from(state.favorites), ["b"]);
  assert.equal(state.loading, false);
  assert.equal(maximum, 1);
  const [key] = storage.keys();
  assert.ok(!key.includes("synthetic-pat"));
  fail = true;
  await state.toggle("a");
  assert.deepEqual(JSON.parse(storage.get(key)), ["b"]);
  assert.equal(harness.failures.length, 1);
  fail = false;
  await render().toggle("a");
  assert.deepEqual(Array.from(render().favorites), ["b", "a"]);
  const reopened = await displayHarness({
    storage,
    prefs: { platform: "services", organization: "test", project: "Other", pat: "new-synthetic-pat" },
  });
  reopened.render((ui) => ui.useFavoriteRepositories());
  await reopened.settle();
  assert.deepEqual(Array.from(reopened.render((ui) => ui.useFavoriteRepositories()).favorites), ["b", "a"]);
  const otherOrg = await displayHarness({
    storage,
    prefs: { platform: "services", organization: "another", project: "Main", pat: "synthetic-pat" },
  });
  otherOrg.render((ui) => ui.useFavoriteRepositories());
  await otherOrg.settle();
  assert.deepEqual(Array.from(otherOrg.render((ui) => ui.useFavoriteRepositories()).favorites), []);
  storage.set(key, "not json");
  const broken = await displayHarness({ storage });
  broken.render((ui) => ui.useFavoriteRepositories());
  await broken.settle();
  assert.equal(broken.render((ui) => ui.useFavoriteRepositories()).ready, false);
  assert.match(broken.render((ui) => ui.useFavoriteRepositories()).problem, /Could not load favorite repositories/u);
  assert.equal(storage.get(key), "not json");
});

test("pipeline approvals use checkmarks while new attention keeps the bell and other status icons stay unchanged", async () => {
  const { ui } = await displayHarness();
  for (const state of pipelineData.actionStates) assert.equal(ui.statusIcon({ state }), "🔔");
  for (const state of pipelineData.actionStates) assert.equal(ui.statusIcon({ state, approvedByMe: true }), "🔔");
  assert.equal(ui.statusIcon({ state: "Running", approvedByMe: true }), "✅");
  assert.equal(ui.statusIcon({ state: "Queued", approvedByMe: true }), "✅");
  assert.equal(ui.statusIcon({ state: "Running" }), "🕒");
  assert.equal(ui.statusIcon({ state: "Queued" }), "🕒");
  assert.equal(ui.statusIcon({ kind: "Pipeline", state: "Running" }), "list");
  assert.equal(ui.statusIcon({ state: "Failed" }), "warning");
  assert.equal(ui.statusIcon({ state: "Succeeded" }), "success");
});

test("the PR menu shows only populated favorite groups and a plain divider only between two populated groups", async () => {
  const { ui } = await displayHarness();
  const launches = [];
  const review = (repository, draft = false) => ({
    key: repository,
    title: `${repository} PR`,
    repository,
    repositoryId: repository,
    assignments: [],
    draft,
  });
  let snapshot = { updated: 1, rows: [], notes: [], reviews: [review("alpha"), review("beta")] };
  let favorites = ["beta", "empty"];
  const menu = Object.assign(() => {}, { Section: "section", Item: "item", Submenu: "submenu" });
  const { default: MenuBar } = await load("menu-bar.tsx", {
    "@raycast/api": {
      environment: {},
      LaunchType: { Background: "background", UserInitiated: "user" },
      Icon: {},
      MenuBarExtra: menu,
      launchCommand: async (options) => launches.push(options),
    },
    "@raycast/utils": {},
    "./azure/pipelines.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { reviewBadges, newReviewBadge },
    "./ui.tsx": {
      useMonitor: () => ({ snapshot }),
      useFavoriteRepositories: () => ({ favorites }),
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
      usePipelineVisibility: pipelineVisibility,
      statusIcon: ui.statusIcon,
    },
  });
  const render = () => {
    const tree = MenuBar();
    return {
      tree,
      management: tree.props.children[2].props.children[0],
      primary: tree.props.children[2],
      secondary: tree.props.children[3],
    };
  };
  let state = render();
  assert.deepEqual(
    Array.from(state.primary.props.children[1], (repo) => repo.props.title),
    ["⭐ beta (1)"],
  );
  assert.equal(state.primary.props.children[1][0].props.children[0].props.title, "beta PR");
  assert.equal(state.secondary.type, "section");
  assert.equal(state.secondary.props.title, undefined);
  assert.deepEqual(
    Array.from(state.secondary.props.children, (repo) => repo.props.title),
    ["alpha (1)"],
  );
  assert.equal(state.management.type, "item");
  assert.equal(state.primary.props.title, "Pull Requests (2)");
  assert.equal(state.primary.type, "section");
  assert.equal(state.primary.props.children[0], state.management);
  assert.equal(state.management.props.title, "Manage Favorites…");
  assert.equal(state.management.props.icon, undefined);
  await state.management.props.onAction();
  assert.deepEqual(JSON.parse(JSON.stringify(launches)), [
    { name: "pull-requests", type: "user", context: { view: "favorites" } },
  ]);
  snapshot = { ...snapshot, reviews: [review("alpha"), review("beta", true)] };
  state = render();
  assert.deepEqual(
    Array.from(state.primary.props.children[1], (repo) => repo.props.title),
    ["alpha (1)"],
  );
  assert.equal(state.secondary, false);
  snapshot = { ...snapshot, reviews: [] };
  state = render();
  assert.equal(state.primary.props.children[1].length, 0);
  assert.equal(state.secondary, false);
  assert.equal(state.management.props.title, "Manage Favorites…");
  snapshot = { ...snapshot, reviews: [review("beta")] };
  state = render();
  assert.equal(state.primary.props.children[1][0].props.title, "⭐ beta (1)");
  assert.equal(state.secondary, false);
  favorites = [];
  assert.equal(render().primary.props.children[1][0].props.title, "beta (1)");
  snapshot = undefined;
  assert.equal(render().management.props.title, "Manage Favorites…");
});

test("menu pipeline badge counts attention only and retains a new request when approved runs are hidden", async () => {
  const { ui } = await displayHarness();
  const run = { key: "build:1", runKey: "build:1", kind: "Run", state: "Running", title: "Deploy #1" };
  const snapshot = {
    updated: 1,
    reviews: [],
    notes: [],
    rows: [
      run,
      { ...run, key: "approval:1", kind: "Request", state: "Approval Requested", approvedByMe: true },
      { ...run, key: "build:2", runKey: "build:2", title: "Deploy #2", approvedByMe: true },
      { ...run, key: "definition:1", kind: "Pipeline" },
    ],
  };
  let includeApproved = true;
  const { default: MenuBar } = await load("menu-bar.tsx", {
    "@raycast/api": {
      environment: {},
      LaunchType: {},
      Icon: {},
      MenuBarExtra: Object.assign(() => {}, { Section: "section", Item: "item", Submenu: "submenu" }),
    },
    "@raycast/utils": {},
    "./azure/pipelines.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": {},
    "./ui.tsx": {
      useMonitor: () => ({ snapshot }),
      useReviewVisibility: () => ({ toggles: [] }),
      useFavoriteRepositories: noFavorites,
      usePipelineVisibility: () => ({ includeApproved, toggle: pipelineVisibility().toggle }),
      statusIcon: ui.statusIcon,
    },
  });
  let tree = MenuBar();
  assert.equal(tree.props.title, "0·1");
  let section = tree.props.children[1];
  assert.equal(section.props.title, "Pipeline Runs, Approvals & Requests (2)");
  assert.equal(section.props.children[0].props.icon, "🔔");
  assert.match(section.props.children[0].props.subtitle, /✅ Approved by you/u);
  assert.equal(section.props.children[1].props.icon, "✅");
  assert.match(section.props.children[1].props.subtitle, /Approved by you/u);
  includeApproved = false;
  tree = MenuBar();
  section = tree.props.children[1];
  assert.equal(section.props.children.length, 1);
  assert.equal(section.props.children[0].key, "approval:1");
  assert.equal(tree.props.title, "0·1");
});

test("favorites launch context routes inside Pull Requests without loading the normal monitor", async () => {
  const { default: PullRequests } = await load("pull-requests.tsx", {
    "@raycast/api": {},
    react: {},
    "./azure/reviews.ts": {},
    "./review-votes.ts": {},
    "./favorite-repositories.tsx": { __esModule: true, default: "favorites-view" },
    "./ui.tsx": { useMonitor: () => assert.fail("Favorites must not load the PR monitor") },
  });
  assert.equal(PullRequests({ launchContext: { view: "favorites" } }).type, "favorites-view");
  assert.equal(typeof PullRequests({}).type, "function");
});

test("the favorites view stays open, keeps stable IDs and row order, and saves each Enter toggle without navigation", async () => {
  let favorites = [];
  const saved = [];
  const data = {
    repositories: [
      { id: "a", name: "Alpha", project: "Main" },
      { id: "b", name: "Beta", project: "Extra" },
    ],
    notes: [],
  };
  const { default: Favorites } = await load("favorite-repositories.tsx", {
    "@raycast/api": {
      Action: "action",
      ActionPanel: "actions",
      Icon: {},
      Keyboard: { Shortcut: { Common: {} } },
      List: Object.assign(() => {}, { EmptyView: "empty", Item: "item", Section: "section" }),
    },
    "@raycast/utils": { usePromise: () => ({ data }) },
    "./azure/http.ts": {},
    "./azure/reviews.ts": {},
    "./config.ts": {},
    "./ui.tsx": {
      useFavoriteRepositories: () => ({
        favorites,
        ready: true,
        toggle: async (id) => {
          saved.push(id);
          favorites = favorites.includes(id) ? favorites.filter((key) => key !== id) : [...favorites, id];
        },
      }),
    },
  });
  const rows = () => Favorites().props.children[1];
  assert.equal(Favorites().props.navigationTitle, "Manage Favorite Repositories");
  assert.equal(Favorites().props.searchBarPlaceholder, "Search repositories and projects");
  await rows()[1].props.actions.props.children[0].props.onAction();
  assert.deepEqual(
    Array.from(rows(), (row) => row.props.id),
    ["a", "b"],
  );
  assert.equal(rows()[1].props.title, "⭐ Beta");
  assert.equal(rows()[1].props.subtitle, "Extra");
  assert.equal(rows()[1].props.actions.props.children[0].props.title, "Unfavorite Repository");
  await rows()[0].props.actions.props.children[0].props.onAction();
  await rows()[1].props.actions.props.children[0].props.onAction();
  assert.deepEqual(saved, ["b", "a", "b"]);
  assert.equal(rows()[0].props.title, "⭐ Alpha");
  assert.equal(rows()[1].props.title, "Beta");
});

test("Browse Pipelines shares the approved filter without removing new attention, history, or definitions", async () => {
  const { ui } = await displayHarness();
  let includeApproved = true;
  const run = {
    key: "build:1",
    runKey: "build:1",
    kind: "Run",
    state: "Running",
    title: "Deploy #1",
    approvedByMe: true,
  };
  const snapshot = {
    notes: [],
    rows: [
      run,
      { ...run, key: "request", kind: "Request", state: "Approval Requested" },
      { ...run, key: "build:2", runKey: "build:2", title: "Deploy #2" },
      { ...run, key: "build:3", runKey: "build:3", state: "Failed", approvedByMe: false },
      { ...run, key: "definition:1", kind: "Pipeline", approvedByMe: false },
    ],
  };
  const { default: Pipelines } = await load("pipelines.tsx", {
    "@raycast/api": {
      Action: "action",
      ActionPanel: Object.assign(() => {}, { Submenu: "submenu" }),
      Icon: {},
      List: Object.assign(() => {}, { EmptyView: "empty", Section: "section", Item: "item" }),
    },
    react: { useState: (initial) => [initial, () => {}] },
    "./azure/pipelines.ts": pipelineData,
    "./ui.tsx": {
      ...ui,
      useFilters: () => ({ filters: {}, change: () => {} }),
      useMonitor: () => ({ snapshot }),
      usePipelineVisibility: () => ({
        includeApproved,
        toggle: {
          title: `${includeApproved ? "Hide" : "Show"} Pipelines I Approved`,
          onAction: () => {
            includeApproved = !includeApproved;
          },
        },
      }),
    },
  });
  let sections = Pipelines().props.children[1];
  assert.equal(sections[0].props.title, "Pipeline Runs, Approvals & Requests");
  assert.deepEqual(
    Array.from(sections[0].props.children, (row) => row.key),
    ["request", "build:2"],
  );
  const filters = sections[0].props.children[0].props.actions.props.children[1].props.children[1];
  assert.equal(filters.props.title, "Filters");
  assert.equal(filters.props.children.props.title, "Hide Pipelines I Approved");
  filters.props.children.props.onAction();
  sections = Pipelines().props.children[1];
  assert.deepEqual(
    Array.from(sections[0].props.children, (row) => row.key),
    ["request"],
  );
  assert.deepEqual(
    Array.from(sections[1].props.children, (row) => row.key),
    ["build:3"],
  );
  assert.deepEqual(
    Array.from(sections[2].props.children, (row) => row.key),
    ["definition:1"],
  );
  assert.equal(
    sections[0].props.children[0].props.actions.props.children[1].props.children[1].props.children.props.title,
    "Show Pipelines I Approved",
  );
});

test("favorites manager hides stale inventory after failure and exposes reload for inventory and local favorites", async () => {
  const reloads = [];
  const { default: Favorites } = await load("favorite-repositories.tsx", {
    "@raycast/api": {
      Action: "action",
      ActionPanel: "actions",
      Icon: {},
      Keyboard: { Shortcut: { Common: {} } },
      List: Object.assign(() => {}, { EmptyView: "empty", Item: "item", Section: "section" }),
    },
    "@raycast/utils": {
      usePromise: () => ({
        data: { repositories: [{ id: "stale", name: "Old account", project: "Old project" }] },
        error: new Error("Credentials rejected"),
        revalidate: async () => reloads.push("inventory"),
      }),
    },
    "./azure/http.ts": {},
    "./azure/reviews.ts": {},
    "./config.ts": {},
    "./ui.tsx": {
      useFavoriteRepositories: () => ({
        favorites: [],
        ready: false,
        problem: "Could not load favorites",
        reload: async () => reloads.push("favorites"),
      }),
    },
  });
  const tree = Favorites();
  assert.equal(tree.props.children[1].length, 0);
  assert.equal(tree.props.children[0].props.title, "Repositories Unavailable");
  assert.match(tree.props.children[0].props.description, /Credentials rejected/u);
  assert.match(tree.props.children[0].props.description, /Could not load favorites/u);
  await tree.props.children[0].props.actions.props.children.props.onAction();
  assert.deepEqual(reloads, ["inventory", "favorites"]);
});
