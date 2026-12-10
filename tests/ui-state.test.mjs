import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import * as pipelineData from "../src/pipeline-state.ts";
import { displayHarness } from "./helpers/ui-display.mjs";

test("shared presentation preserves age boundaries, search terms, branches, and personal review labels", async () => {
  const { ui } = await displayHarness();
  const now = Date.parse("2026-12-10T12:00:00Z");
  const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
  for (const [label, boundary] of [
    ["Last 24 Hours", 1],
    ["Last 7 Days", 7],
    ["Last 30 Days", 30],
  ]) {
    assert.equal(ui.matchesAge(daysAgo(boundary), label, now), true);
    assert.equal(ui.matchesAge(daysAgo(boundary + 0.001), label, now), false);
  }
  assert.equal(ui.matchesAge(daysAgo(30), "Older Than 30 Days", now), false);
  assert.equal(ui.matchesAge(daysAgo(31), "Older Than 30 Days", now), true);
  assert.equal(ui.matchesAge(undefined, undefined, now), true);
  assert.equal(ui.matchesAge("invalid", "Last 7 Days", now), false);
  assert.equal(ui.matchesSearch("  RELAY deploy  ", "Relay API", undefined, "Deploy #42"), true);
  assert.equal(ui.matchesSearch("relay missing", "Relay API"), false);
  assert.equal(ui.matchesSearch("", undefined), true);
  assert.deepEqual(Array.from(ui.distinct(["Beta", undefined, "Alpha", "Beta", ""])), ["Alpha", "Beta"]);
  assert.equal(ui.branchName("refs/heads/main"), "main");
  assert.equal(ui.branchName("refs/tags/v1"), "refs/tags/v1");
  assert.equal(ui.branchName(), "");
  const assignments = [
    { kind: "direct", required: true, vote: 0 },
    { kind: "group", name: "Team", required: false, vote: 10 },
  ];
  assert.equal(ui.reviewLabel({ assignments }), "Direct · Required / Group: Team · Optional");
  assert.equal(
    ui.reviewLabel({ assignments: [{ ...assignments[0], vote: 5 }] }),
    "Approved by You · Direct · Required",
  );
});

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
