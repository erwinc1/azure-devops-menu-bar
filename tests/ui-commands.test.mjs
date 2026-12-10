import assert from "node:assert/strict";
import { test } from "node:test";
import { groupReviewsByRepository, matchesReviewVisibility } from "../src/azure/reviews.ts";
import * as pipelineData from "../src/pipeline-state.ts";
import { newReviewBadge, reviewBadges } from "../src/review-votes.ts";
import { load } from "./helpers/ui-harness.mjs";
import { displayHarness } from "./helpers/ui-display.mjs";

const noFavorites = () => ({ favorites: [], initialized: true, loading: false });

const pipelineVisibility = () => ({
  includeApproved: true,
  toggle: { key: "approved-pipelines", title: "Hide Pipelines I Approved", onAction: () => {} },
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
    "./pipeline-state.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": {},
    "./hooks/use-monitor.ts": { useMonitor: () => ({}) },
    "./hooks/use-visibility.ts": {
      useReviewVisibility: () => ({ toggles: [] }),
      usePipelineVisibility: pipelineVisibility,
    },
    "./hooks/use-favorite-repositories.ts": { useFavoriteRepositories: noFavorites },
    "./ui.tsx": {},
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
    "./pipeline-state.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { newReviewBadge, reviewBadges },
    "./hooks/use-monitor.ts": { useMonitor: () => ({ snapshot, openReview: async (pr) => opened.push(pr.key) }) },
    "./hooks/use-visibility.ts": {
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
      usePipelineVisibility: pipelineVisibility,
    },
    "./hooks/use-favorite-repositories.ts": { useFavoriteRepositories: noFavorites },
    "./ui.tsx": {},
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
    "./hooks/use-monitor.ts": {
      useMonitor: () => ({
        snapshot: { reviews: [pr], newReviewKeys: ["pr"], notes: [] },
        markReviewOpened: async (key) => opened.push(key),
      }),
    },
    "./hooks/use-visibility.ts": { useReviewVisibility: () => ({ visibility: {}, toggles: [] }) },
    "./hooks/use-favorite-repositories.ts": { useFavoriteRepositories: () => ({ favorites: ["repo"] }) },
    "./ui.tsx": {
      useFilters: () => ({ filters: {}, change: () => {} }),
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
    "./pipeline-state.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": { reviewBadges, newReviewBadge },
    "./hooks/use-monitor.ts": { useMonitor: () => ({ snapshot }) },
    "./hooks/use-favorite-repositories.ts": { useFavoriteRepositories: () => ({ favorites, initialized: true }) },
    "./hooks/use-visibility.ts": {
      useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
      usePipelineVisibility: pipelineVisibility,
    },
    "./ui.tsx": { statusIcon: ui.statusIcon },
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
    "./pipeline-state.ts": pipelineData,
    "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
    "./review-votes.ts": {},
    "./hooks/use-monitor.ts": { useMonitor: () => ({ snapshot }) },
    "./hooks/use-visibility.ts": {
      useReviewVisibility: () => ({ toggles: [] }),
      usePipelineVisibility: () => ({ includeApproved, toggle: pipelineVisibility().toggle }),
    },
    "./hooks/use-favorite-repositories.ts": { useFavoriteRepositories: noFavorites },
    "./ui.tsx": { statusIcon: ui.statusIcon },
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

test("real favorites loading preserves the cached menu layout and defers lower content only on a cache miss", async () => {
  const cache = new Map();
  const storage = new Map();
  const seed = await displayHarness({ cache, storage });
  seed.render((ui) => ui.useFavoriteRepositories());
  await seed.settle();
  await seed.render((ui) => ui.useFavoriteRepositories()).toggle("beta");
  const snapshot = {
    updated: 1,
    rows: [],
    notes: [],
    reviews: ["alpha", "beta"].map((repository) => ({
      key: repository,
      repository,
      repositoryId: repository,
      title: `${repository} PR`,
      assignments: [],
    })),
  };
  for (const mode of ["cached", "cold", "failure", "malformed", "cached-failure"]) {
    const cold = mode !== "cached" && mode !== "cached-failure";
    const pending = Promise.withResolvers();
    const harness = await displayHarness({ cache: cold ? new Map() : cache, storage, read: () => pending.promise });
    const menu = Object.assign(() => {}, { Section: "section", Item: "item", Submenu: "submenu" });
    const { default: MenuBar } = await load("menu-bar.tsx", {
      "@raycast/api": {
        environment: {},
        LaunchType: { Background: "background" },
        Icon: {},
        MenuBarExtra: menu,
      },
      "@raycast/utils": {},
      "./pipeline-state.ts": pipelineData,
      "./azure/reviews.ts": { groupReviewsByRepository, matchesReviewVisibility },
      "./review-votes.ts": { reviewBadges, newReviewBadge },
      "./hooks/use-monitor.ts": { useMonitor: () => ({ snapshot }) },
      "./hooks/use-favorite-repositories.ts": { useFavoriteRepositories: harness.ui.useFavoriteRepositories },
      "./hooks/use-visibility.ts": {
        useReviewVisibility: () => ({ visibility: {}, toggles: [] }),
        usePipelineVisibility: pipelineVisibility,
      },
      "./ui.tsx": {},
    });
    const render = () => harness.render(() => MenuBar());
    const outline = (node) =>
      Array.isArray(node)
        ? Array.from(node, outline)
        : node && { title: node.props.title, children: outline(node.props.children) };
    const before = render();
    if (cold) {
      assert.equal(before.props.children[2].props.children[1], false);
      assert.equal(before.props.children[3], false);
      assert.equal(Boolean(before.props.children[4]), false);
    } else {
      assert.equal(before.props.children[2].props.children[1][0].props.title, "⭐ beta (1)");
      assert.equal(before.props.children[3].props.children[0].props.title, "alpha (1)");
      assert.equal(before.props.children[4].props.title, "Settings and Capabilities");
    }
    if (mode === "failure" || mode === "cached-failure") pending.reject(new Error("Local storage unavailable"));
    else if (mode === "malformed") pending.resolve("not json");
    else pending.resolve([...storage.values()][0]);
    await harness.settle();
    const after = render();
    if (mode === "failure" || mode === "malformed") {
      assert.match(after.props.children[0].props.children[1].props.title, /Could not load favorite repositories/u);
      assert.deepEqual(
        Array.from(after.props.children[2].props.children[1], (repo) => repo.props.title),
        ["alpha (1)", "beta (1)"],
      );
      assert.equal(after.props.children[3], false);
      assert.equal(after.props.title, "2·0");
      assert.equal(after.props.children[4].props.title, "Settings and Capabilities");
      continue;
    }
    assert.equal(after.props.children[2].props.children[1][0].props.title, "⭐ beta (1)");
    if (!cold) assert.deepEqual(outline(before.props.children.slice(2)), outline(after.props.children.slice(2)));
  }
});

test("favorites launch context routes inside Pull Requests without loading the normal monitor", async () => {
  const { default: PullRequests } = await load("pull-requests.tsx", {
    "@raycast/api": {},
    react: {},
    "./azure/reviews.ts": {},
    "./review-votes.ts": {},
    "./favorite-repositories.tsx": { __esModule: true, default: "favorites-view" },
    "./hooks/use-monitor.ts": { useMonitor: () => assert.fail("Favorites must not load the PR monitor") },
    "./hooks/use-favorite-repositories.ts": {},
    "./hooks/use-visibility.ts": {},
    "./ui.tsx": {},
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
      Icon: { Star: "star" },
      Keyboard: { Shortcut: { Common: {} } },
      List: Object.assign(() => {}, { EmptyView: "empty", Item: "item", Section: "section" }),
    },
    "@raycast/utils": { usePromise: () => ({ data }) },
    "./azure/http.ts": {},
    "./azure/repositories.ts": {},
    "./config.ts": {},
    "./hooks/use-favorite-repositories.ts": {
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
  const section = () => Favorites().props.children[1];
  const rows = () => section().props.children;
  assert.equal(Favorites().props.navigationTitle, undefined);
  assert.equal(section().props.title, "Manage Favorite Repositories");
  assert.equal(Favorites().props.searchBarPlaceholder, "Search repositories and projects");
  assert.equal(rows()[1].props.actions.props.children[0].props.icon, "star");
  await rows()[1].props.actions.props.children[0].props.onAction();
  assert.deepEqual(
    Array.from(rows(), (row) => row.props.id),
    ["a", "b"],
  );
  assert.equal(rows()[1].props.title, "⭐ Beta");
  assert.equal(rows()[1].props.subtitle, "Extra");
  assert.equal(rows()[1].props.actions.props.children[0].props.title, "Unfavorite Repository");
  assert.equal(rows()[1].props.actions.props.children[0].props.icon, "star");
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
    "./pipeline-state.ts": pipelineData,
    "./hooks/use-monitor.ts": { useMonitor: () => ({ snapshot }) },
    "./hooks/use-visibility.ts": {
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
    "./ui.tsx": {
      ...ui,
      useFilters: () => ({ filters: {}, change: () => {} }),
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
    "./azure/repositories.ts": {},
    "./config.ts": {},
    "./hooks/use-favorite-repositories.ts": {
      useFavoriteRepositories: () => ({
        favorites: [],
        ready: false,
        problem: "Could not load favorites",
        reload: async () => reloads.push("favorites"),
      }),
    },
  });
  const tree = Favorites();
  assert.equal(tree.props.children[1], false);
  assert.equal(tree.props.children[0].props.title, "Repositories Unavailable");
  assert.match(tree.props.children[0].props.description, /Credentials rejected/u);
  assert.match(tree.props.children[0].props.description, /Could not load favorites/u);
  await tree.props.children[0].props.actions.props.children.props.onAction();
  assert.deepEqual(reloads, ["inventory", "favorites"]);
});
