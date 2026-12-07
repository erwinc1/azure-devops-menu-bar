import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { groupReviewsByRepository, matchesReviewVisibility } from "../src/azure/reviews.ts";
import { newReviewBadge, reviewBadges } from "../src/review-votes.ts";

const require = createRequire(import.meta.url);
async function load(path, stubs) {
  const source = await readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports,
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

async function monitorHarness({ mode = "view", cached, refresh, notify = async () => {}, demo } = {}) {
  const cells = [];
  let cursor = 0;
  let execute;
  const { useMonitor } = await load("ui.tsx", {
    "@raycast/api": {
      Cache: class {},
      environment: { isDevelopment: Boolean(demo), supportPath: "/synthetic-monitor" },
      getPreferenceValues: () => ({ organization: "example" }),
    },
    "@raycast/utils": {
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
        return [cells[index], (value) => (cells[index] = value)];
      },
      useRef: (initial) => {
        const index = cursor++;
        cells[index] ??= { current: initial };
        return cells[index];
      },
      useCallback: (fn) => fn,
    },
    "./azure/pipelines.ts": {},
    "./azure/reviews.ts": {},
    "./demo.ts": { demoSnapshot: demo },
    "./monitor.ts": { readCachedSnapshot: () => ({ snapshot: cached }), refresh },
    "./refresh-feedback.ts": { notify },
  });
  return {
    render() {
      cursor = 0;
      return useMonitor(mode);
    },
    execute: () => execute(),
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
  const demo = { updated: 1 };
  const harness = await monitorHarness({
    demo,
    refresh: () => assert.fail("Demo must not access Azure DevOps"),
    notify: () => assert.fail("Demo must not notify"),
  });
  harness.render();
  await harness.execute();
  assert.equal(harness.render().snapshot, demo);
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
      useMonitor: () => ({ snapshot }),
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
});
