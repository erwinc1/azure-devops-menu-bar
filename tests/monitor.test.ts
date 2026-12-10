import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { matchesReviewVisibility, requiredChecksUnavailable } from "../src/azure/reviews.ts";
import { configure, digest, type Prefs } from "../src/config.ts";
import {
  acknowledgeNewReviews,
  eventsIn,
  expireNewReviews,
  readCachedSnapshot,
  refresh,
  Store,
  transitions,
  type Snapshot,
} from "../src/monitor.ts";

const prefs: Prefs = {
  platform: "services",
  organization: "test",
  project: "Test Project",
  pat: "demo-fake-pat-only-for-local-tests",
};
const guid = "bc66aab0-b637-4339-b269-92bf1d5a81fa";
const approvalId = "bc66aab0-b637-4339-b269-92bf1d5a81fb";
const now = Date.parse("2026-12-07T13:00:00.000Z");
const finish = new Date(now + 5_000).toISOString();

const initial: Snapshot = {
  rows: [],
  reviews: [],
  notes: [],
  approvals: "available",
  environments: "available",
  release: "unavailable",
  updated: now,
  projectUrl: "https://example.test",
};

const withFailure: Snapshot = {
  ...initial,
  updated: now + 10_000,
  rows: [
    {
      key: "build:2",
      title: "CI #2",
      pipeline: "CI",
      kind: "Run",
      url: initial.projectUrl,
      state: "Failed",
      event: "failed",
      finishedAt: finish,
    },
  ],
};

async function folderFor(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "azure-devops-monitor-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

function pauseFetch(fetcher: typeof fetch) {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const paused: typeof fetch = async (request, init) => {
    entered.resolve();
    await gate.promise;
    return fetcher(request, init);
  };
  return { fetcher: paused, entered: entered.promise, release: gate.resolve };
}

test("initial sync records fingerprints but suppresses notifications", () => {
  const seen = new Set<string>();
  assert.deepEqual(
    transitions(undefined, withFailure, (key) => (seen.add(key), true), configure(prefs).notifications),
    [],
  );
  assert.equal(seen.size, 1);
});

test("fingerprints exclude mutable titles, timestamps and result display strings", () => {
  const a = eventsIn(withFailure);
  const b = eventsIn({
    ...withFailure,
    rows: withFailure.rows.map((row) => ({ ...row, title: "Renamed", date: finish, result: "failed" })),
  });
  assert.deepEqual(
    a.map((event) => event.fingerprint),
    b.map((event) => event.fingerprint),
  );
  assert.equal(a[0].detail, "CI #2 (Failed)");
  assert.equal(b[0].detail, "CI: Renamed (Failed)");
  const c = eventsIn({ ...withFailure, rows: withFailure.rows.map((row) => ({ ...row, event: "canceled" })) });
  assert.notEqual(a[0].fingerprint, c[0].fingerprint);
});

test("pipeline event details identify partially successful runs and classic release pipelines", () => {
  const events = eventsIn({
    ...withFailure,
    rows: [
      { ...withFailure.rows[0], state: "Partially Succeeded" },
      { ...withFailure.rows[0], key: "release:3", pipeline: "Deploy Service", title: "Release-3 / Production" },
    ],
  });
  assert.deepEqual(
    events.map((event) => event.detail),
    ["CI #2 (Partially Succeeded)", "Deploy Service: Release-3 / Production (Failed)"],
  );
});

test("transitions ignore old terminal backfill and newly available optional capabilities", () => {
  const after: Snapshot = {
    ...withFailure,
    approvals: "available",
    rows: [
      { ...withFailure.rows[0], finishedAt: new Date(now - 300_000).toISOString() },
      { ...withFailure.rows[0], key: "approval:3", state: "Approval Requested", event: "approval" },
    ],
  };
  assert.deepEqual(
    transitions({ ...initial, approvals: "unavailable" }, after, () => true, configure(prefs).notifications),
    [],
  );
});

test("rollback is atomic for snapshots, membership and the ledger; readers see the previous complete state", async (t) => {
  const folder = await folderFor(t);
  const writer = new Store(folder);
  const reader = new Store(folder);
  try {
    writer.begin();
    writer.save("scope", "digest", { snapshot: initial, releaseProbe: now });
    writer.finish(true);
    writer.begin();
    writer.save("scope", "digest", { snapshot: withFailure, releaseProbe: now });
    writer.saveGroups("account", { expires: now + 1000, value: { user: { id: guid }, groups: [] } });
    writer.remember("scope", "event");
    assert.deepEqual(reader.cached("digest")?.snapshot, initial);
    writer.finish(false);
    assert.deepEqual(reader.cached("digest")?.snapshot, initial);
    assert.equal(reader.groups("account"), undefined);
    assert.equal(writer.remember("scope", "event"), true);
  } finally {
    writer.close();
    reader.close();
  }
});

function mockAzure() {
  const calls: URL[] = [];
  const state = {
    failed: false,
    incomplete: false,
    forbidden: false,
    reviewVote: undefined as number | undefined,
    reviewIds: [1],
    approval: undefined as "pending" | "approved" | undefined,
  };
  const definition = { id: 1, name: "Continuous Integration" };
  const fetcher: typeof fetch = async (resource) => {
    const url = new URL(String(resource));
    calls.push(url);
    if (url.pathname.endsWith("connectionData")) {
      return state.forbidden ? Response.json({}, { status: 401 }) : Response.json({ authenticatedUser: { id: guid } });
    }
    if (url.pathname.endsWith("identities")) return Response.json({ value: [{ id: guid, memberOf: [] }] });
    if (url.pathname.includes("graph/descriptors")) return Response.json({}, { status: 404 });
    if (
      url.pathname.endsWith("git/pullrequests") &&
      url.searchParams.get("$skip") === "0" &&
      state.reviewVote !== undefined
    )
      return Response.json({
        value: state.reviewIds.map((id) => ({
          pullRequestId: id,
          title: "Review",
          status: "active",
          repository: { id: "repo", name: "Repo" },
          creationDate: finish,
          reviewers: [{ id: guid, vote: state.reviewVote }],
        })),
      });
    if (url.pathname.endsWith("build/definitions")) return Response.json({ value: [definition] });
    if (url.pathname.endsWith("build/builds")) {
      if (state.incomplete) return Response.json({ message: prefs.pat }, { status: 503 });
      if (url.searchParams.get("statusFilter") === "completed" && state.failed) {
        return Response.json({
          value: [
            {
              id: 2,
              definition,
              status: "completed",
              result: "failed",
              finishTime: finish,
            },
          ],
        });
      }
      return Response.json({
        value:
          url.searchParams.get("statusFilter") !== "completed" && state.approval
            ? [{ id: 3, definition, status: "inProgress" }]
            : [],
      });
    }
    if (url.pathname.endsWith("build/builds/3/timeline")) {
      return Response.json({ records: [{ id: approvalId, type: "Checkpoint.Approval", state: "inProgress" }] });
    }
    if (url.pathname.endsWith("pipelines/approvals")) {
      return Response.json({
        value: [
          {
            id: approvalId,
            status: state.approval,
            steps: [{ status: state.approval, assignedApprover: { id: guid } }],
          },
        ],
      });
    }
    if (url.pathname.includes("environments") || url.hostname.startsWith("vsrm.")) {
      return Response.json({}, { status: 403 });
    }
    return Response.json({ value: [] });
  };
  return { calls, state, fetcher };
}

test(
  "refresh overlaps PRs, build lists, pipeline branches, and checks under a four-request cap",
  { timeout: 5_000 },
  async (t) => {
    const folder = await folderFor(t);
    const { fetcher, state } = mockAzure();
    state.approval = "pending";
    const initialReads = new Set<string>();
    const firstWave = Promise.withResolvers<void>();
    const definitions = Promise.withResolvers<void>();
    const downstream = new Set<string>();
    let inFlight = 0;
    let peak = 0;
    t.signal.addEventListener(
      "abort",
      () => {
        firstWave.resolve();
        definitions.resolve();
      },
      { once: true },
    );
    const fetch: typeof fetcher = async (resource, init) => {
      const url = new URL(String(resource));
      const path = url.pathname.split("/_apis/")[1];
      const skip = url.searchParams.get("$skip");
      const status = url.searchParams.get("statusFilter");
      peak = Math.max(peak, ++inFlight);
      try {
        if (path === "build/definitions" || path === "build/builds" || (path === "git/pullrequests" && skip === "0")) {
          initialReads.add(status ?? path);
          if (initialReads.size === 4) firstWave.resolve();
          await firstWave.promise;
        }
        if (path === "build/definitions") await definitions.promise;
        if (
          ["pipelines/environments", "release/definitions", "pipelines/approvals", "policy/evaluations"].includes(path)
        ) {
          downstream.add(path);
          if (downstream.size === 4) definitions.resolve();
        }
        await setImmediate();
        if (path === "git/pullrequests" && skip === "0") {
          return Response.json({
            value: [
              {
                pullRequestId: 1,
                title: "Review",
                status: "active",
                repository: { id: "repo", name: "Repo", project: { id: guid } },
                creationDate: finish,
                reviewers: [{ id: guid }],
              },
            ],
          });
        }
        return await fetcher(resource, init);
      } finally {
        inFlight--;
      }
    };
    const result = await refresh(folder, prefs, false, { fetch, clock: () => now });
    assert.equal(result.problem, undefined);
    assert.equal(peak, 4);
    assert.equal(downstream.size, 4);
    assert.equal(result.snapshot?.reviews[0]?.requiredChecks, "no-failures");
    assert.ok(result.snapshot?.rows.some(({ key }) => key === `approval:${approvalId}`));
  },
);

test("a concurrent access denial revokes the cached snapshot even when another request fails", async (t) => {
  const folder = await folderFor(t);
  const { fetcher } = mockAzure();
  const run = (fetch: typeof fetcher) => refresh(folder, prefs, false, { fetch, clock: () => now });
  assert.ok((await run(fetcher)).snapshot);
  const result = await run(async (resource, init) => {
    const path = new URL(String(resource)).pathname;
    if (path.endsWith("git/pullrequests")) return Response.json({}, { status: 503 });
    if (path.endsWith("build/definitions")) return Response.json({}, { status: 403 });
    return fetcher(resource, init);
  });
  assert.match(result.problem ?? "", /HTTP 403/u);
  assert.equal(result.snapshot, undefined);
  assert.equal(readCachedSnapshot(folder, prefs).snapshot, undefined);
});

test("scheduled refreshes honor the interval and negative Release probe cache; manual refresh ignores both", async (t) => {
  const folder = await folderFor(t);
  const { calls, fetcher } = mockAzure();
  const run = (scheduled: boolean, elapsed: number) =>
    refresh(folder, { ...prefs, refreshMinutes: "20" }, scheduled, { fetch: fetcher, clock: () => now + elapsed });
  const first = await run(false, 0);
  assert.equal(first.snapshot?.release, "unavailable");
  const requests = calls.length;
  assert.equal((await run(true, 600_000)).snapshot?.updated, now);
  assert.equal(calls.length, requests);
  assert.equal((await run(true, 1_200_000)).snapshot?.updated, now + 1_200_000);
  assert.equal(calls.filter((url) => url.hostname.startsWith("vsrm.")).length, 1);
  assert.equal(calls.filter((url) => url.pathname.endsWith("identities")).length, 1);
  assert.equal((await run(false, 1_201_000)).snapshot?.updated, now + 1_201_000);
  assert.equal(calls.filter((url) => url.hostname.startsWith("vsrm.")).length, 2);
});

test("one- and five-minute background refreshes are due at their start-to-start threshold", async (t) => {
  for (const minutes of ["1", "5"] as const) {
    const folder = await folderFor(t);
    const { calls, fetcher } = mockAzure();
    const interval = Number(minutes) * 60_000;
    const run = (elapsed: number) => {
      let tick = 0;
      return refresh(folder, { ...prefs, refreshMinutes: minutes }, true, {
        fetch: fetcher,
        clock: () => now + elapsed + (tick++ ? 5_000 : 0),
      });
    };
    const first = await run(0);
    assert.equal(first.snapshot?.updated, now + 5_000);
    const requests = calls.length;
    assert.deepEqual(await run(interval - 1), { snapshot: first.snapshot });
    assert.equal(calls.length, requests);
    assert.equal((await run(interval)).snapshot?.updated, now + interval + 5_000);
    assert.ok(calls.length > requests);
  }
});

test("refresh fills in approved PRs from a fresh legacy cache without generating review notifications", async (t) => {
  const folder = await folderFor(t);
  const { state, fetcher } = mockAzure();
  const store = new Store(folder);
  try {
    const config = configure(prefs);
    const tag = store.authTag(config.scope, config.pat);
    assert.ok(tag);
    const accountKey = digest(JSON.stringify([config.platform, config.hosts.core, guid]));
    const scope = digest(JSON.stringify([config.scope, accountKey]));
    store.save(scope, tag, { snapshot: { ...initial, approvalQueueVersion: 2 }, releaseProbe: now });
  } finally {
    store.close();
  }
  assert.deepEqual(readCachedSnapshot(folder, prefs).snapshot?.reviews, []);
  const run = (scheduled: boolean, elapsed: number) =>
    refresh(folder, prefs, scheduled, { fetch: fetcher, clock: () => now + elapsed });
  state.reviewVote = 5;
  const first = await run(true, 10_000);
  assert.equal(first.problem, undefined);
  assert.equal(first.snapshot?.reviews[0].assignments[0].vote, 5);
  assert.deepEqual(first.events, []);
  assert.deepEqual(readCachedSnapshot(folder, prefs).snapshot?.reviews, first.snapshot?.reviews);
  state.reviewVote = 0;
  assert.deepEqual(
    (await run(false, 20_000)).events?.map((event) => event.kind),
    ["direct"],
  );
});

test("activity metadata upgrades a fresh cache without resetting the baseline or replaying notifications", async (t) => {
  const folder = await folderFor(t);
  const { calls, fetcher } = mockAzure();
  const run = (elapsed: number) => refresh(folder, prefs, true, { fetch: fetcher, clock: () => now + elapsed });
  const first = await run(0);
  assert.equal(first.snapshot?.activityVersion, 1);
  const store = new Store(folder);
  try {
    const config = configure(prefs);
    const tag = store.authTag(config.snapshotScope, config.pat, false);
    assert.ok(tag);
    const cached = store.cached(tag);
    assert.ok(cached);
    delete cached.snapshot.activityVersion;
    store.updateCached(tag, cached);
  } finally {
    store.close();
  }
  const before = calls.length;
  const upgraded = await run(1_000);
  assert.equal(upgraded.problem, undefined);
  assert.equal(upgraded.snapshot?.activityVersion, 1);
  assert.ok(calls.length > before);
  assert.deepEqual(upgraded.events, []);
  const after = calls.length;
  assert.equal((await run(1_001)).snapshot?.updated, now + 1_000);
  assert.equal(calls.length, after);
});

test("opening the menu fetches even when the last snapshot is fresh", async (t) => {
  const folder = await folderFor(t);
  const { calls, fetcher } = mockAzure();
  assert.deepEqual(readCachedSnapshot(folder, prefs), {});
  assert.deepEqual(await readdir(folder), []);
  const run = (elapsed: number, scheduled: boolean) =>
    refresh(folder, prefs, scheduled, {
      fetch: fetcher,
      clock: () => now + elapsed,
      reuseOverlappingRefresh: true,
      reuseOverlappingRefreshSince: scheduled ? undefined : now + elapsed,
    });
  const first = await run(0, false);
  assert.equal(first.snapshot?.updated, now);
  assert.deepEqual(readCachedSnapshot(folder, prefs), { snapshot: first.snapshot });
  assert.equal(readCachedSnapshot(folder, { ...prefs, project: "Other Project" }).snapshot, undefined);
  const requests = calls.length;
  assert.deepEqual(await run(1_000, true), { snapshot: first.snapshot });
  assert.equal(calls.length, requests);
  assert.equal((await run(1_001, false)).snapshot?.updated, now + 1_001);
  assert.ok(calls.length > requests);
});

test("manual refresh clears a resolved YAML approval before the next scheduled refresh", async (t) => {
  const folder = await folderFor(t);
  const { fetcher, state } = mockAzure();
  const run = (elapsed: number, scheduled: boolean) =>
    refresh(folder, prefs, scheduled, { fetch: fetcher, clock: () => now + elapsed });
  const approvalsIn = (snapshot?: Snapshot) => snapshot?.rows.filter((row) => row.state === "Approval Requested");
  state.approval = "pending";
  const first = await run(0, true);
  assert.equal(first.problem, undefined);
  assert.deepEqual(
    approvalsIn(first.snapshot)?.map((row) => row.key),
    [`approval:${approvalId}`],
  );
  state.approval = "approved";
  const cached = await run(10_000, true);
  assert.equal(cached.snapshot?.updated, now);
  assert.deepEqual(
    approvalsIn(cached.snapshot)?.map((row) => row.key),
    [`approval:${approvalId}`],
  );
  const manual = await run(10_001, false);
  assert.equal(manual.problem, undefined);
  assert.equal(manual.snapshot?.updated, now + 10_001);
  assert.deepEqual(approvalsIn(manual.snapshot), []);
  assert.deepEqual(approvalsIn(readCachedSnapshot(folder, prefs).snapshot), []);
});

test("PR-only projects add group-assigned reviews but never pipelines or direct-only PRs", async (t) => {
  const folder = await folderFor(t);
  const { fetcher } = mockAzure();
  const group = { id: "member-group", descriptor: "Group;member" };
  const mainProjectId = "bc66aab0-b637-4339-b269-92bf1d5a81fc";
  const extraProjectId = "bc66aab0-b637-4339-b269-92bf1d5a81fd";
  const pr = (pullRequestId: number, reviewers: { id: string; vote?: number; isRequired?: boolean }[]) => ({
    pullRequestId,
    title: `Review ${pullRequestId}`,
    status: "active",
    repository: {
      id: `repo-${pullRequestId}`,
      name: "Repo",
      project: { id: pullRequestId === 1 ? mainProjectId : extraProjectId },
    },
    creationDate: finish,
    reviewers,
  });
  const policy = (status: string, isBlocking = true, isEnabled = true, isDeleted = false) => ({
    status,
    configuration: { isBlocking, isEnabled, isDeleted },
  });
  let approvedPrPolicy = "rejected";
  const policyReads = new Set<number>();
  const extras: URL[] = [];
  const fetchExtra: typeof fetch = async (resource, init) => {
    const url = new URL(String(resource));
    if (url.pathname.endsWith("identities")) {
      return Response.json({
        value: url.searchParams.has("descriptors")
          ? [{ ...group, memberOf: [] }]
          : [{ id: guid, memberOf: [group.descriptor] }],
      });
    }
    if (url.pathname.includes("/Missing%20Project/")) return Response.json({}, { status: 404 });
    if (url.pathname.endsWith("/policy/evaluations")) {
      const pullRequestId = Number(url.searchParams.get("artifactId")?.split("/").at(-1));
      const id = pullRequestId === 1 ? mainProjectId : extraProjectId;
      assert.equal(url.pathname, `/test/${id}/_apis/policy/evaluations`);
      assert.equal(url.searchParams.get("artifactId"), `vstfs:///CodeReview/CodeReviewId/${id}/${pullRequestId}`);
      assert.equal(url.searchParams.get("api-version"), "7.1-preview.1");
      policyReads.add(pullRequestId);
      if (pullRequestId === 3) return Response.json({}, { status: 403 });
      if (pullRequestId === 2) return Response.json({ value: [policy("broken")] });
      if (pullRequestId === 5) return Response.json({ value: [policy(approvedPrPolicy), policy("rejected", false)] });
      return Response.json({
        value: [
          policy("rejected", false),
          policy("broken", true, false),
          policy("rejected", true, true, true),
          policy("queued"),
          policy("running"),
          policy("notApplicable"),
          policy("approved"),
        ],
      });
    }
    const isExtra = url.pathname.includes("/Extra%20Project/");
    if (isExtra) extras.push(url);
    if (url.pathname.endsWith("git/pullrequests")) {
      const rows = isExtra
        ? [
            pr(2, [{ id: group.id, isRequired: true }]),
            pr(3, [{ id: group.id, isRequired: false }]),
            pr(4, [{ id: guid }]),
            pr(5, [{ id: group.id }, { id: guid, vote: 5 }]),
            pr(6, [{ id: "another-group" }]),
          ]
        : [pr(1, [{ id: guid }])];
      return Response.json({ value: url.searchParams.get("$skip") === "0" ? rows : [] });
    }
    return fetcher(resource, init);
  };
  assert.ok((await refresh(folder, prefs, false, { fetch: fetchExtra, clock: () => now })).snapshot);
  const configured = { ...prefs, prOnlyProjects: "Extra Project, Missing Project" };
  assert.equal(readCachedSnapshot(folder, configured).snapshot, undefined);
  const paused = pauseFetch(fetchExtra);
  const opening = refresh(folder, prefs, false, {
    fetch: paused.fetcher,
    clock: () => now + 500,
    reuseOverlappingRefresh: true,
  });
  await paused.entered;
  const configuring = refresh(folder, configured, false, {
    fetch: fetchExtra,
    clock: () => now + 1_000,
  });
  paused.release();
  assert.equal((await opening).problem, undefined);
  const result = await configuring;
  assert.equal(result.problem, undefined);
  assert.ok(result.snapshot);
  const clearedPrefs = { ...prefs, prOnlyProjects: "" };
  assert.deepEqual(
    readCachedSnapshot(folder, clearedPrefs).snapshot?.reviews.map(({ key }) => key),
    ["repo-1:1"],
  );
  assert.deepEqual(
    result.snapshot.reviews.map(({ key }) => key),
    ["repo-1:1", "repo-2:2", "repo-3:3", "repo-5:5"],
  );
  assert.deepEqual(policyReads, new Set([1, 2, 3, 5]));
  assert.deepEqual(
    result.snapshot.reviews.map(({ requiredChecks }) => requiredChecks),
    ["no-failures", "failed", "unavailable", "failed"],
  );
  assert.ok(result.snapshot.notes.includes(requiredChecksUnavailable));
  assert.deepEqual(
    result.snapshot.reviews.filter((review) => matchesReviewVisibility(review)).map(({ key }) => key),
    ["repo-1:1", "repo-2:2", "repo-3:3", "repo-5:5"],
  );
  assert.deepEqual(
    result.snapshot.reviews
      .filter((review) => matchesReviewVisibility(review, { includeApproved: false }))
      .map(({ key }) => key),
    ["repo-1:1", "repo-2:2", "repo-3:3"],
  );
  assert.deepEqual(
    result.snapshot.reviews.slice(1, 3).map(({ assignments }) => assignments[0].required),
    [true, false],
  );
  assert.match(result.snapshot.reviews[1].url, /\/Extra%20Project\/_git\/repo-2\/pullrequest\/2$/u);
  assert.ok(extras.length > 0);
  assert.ok(extras.every((url) => url.pathname.endsWith("/_apis/git/pullrequests")));
  assert.ok(result.snapshot.rows.some((row) => row.url.includes("/Test%20Project/_build")));
  assert.ok(result.snapshot.notes.some((note) => note.includes('PR-only project "Missing Project" is unavailable')));
  const menu = readCachedSnapshot(folder, configured);
  assert.equal(menu.snapshot?.updated, now + 1_000);
  assert.deepEqual(
    menu.snapshot?.reviews.map(({ key }) => key),
    ["repo-1:1", "repo-2:2", "repo-3:3", "repo-5:5"],
  );
  assert.equal(readCachedSnapshot(folder, { ...configured, pat: "different PAT" }).snapshot, undefined);
  assert.equal(readCachedSnapshot(folder, { ...configured, project: "Other Project" }).snapshot, undefined);
  const scheduled = await refresh(folder, configured, true, {
    fetch: () => assert.fail("a fresh snapshot should not be fetched again"),
    clock: () => now + 2_000,
    reuseOverlappingRefresh: true,
  });
  assert.deepEqual(scheduled, menu);
  approvedPrPolicy = "approved";
  const later = await refresh(folder, configured, true, {
    fetch: fetchExtra,
    clock: () => now + 601_000,
    reuseOverlappingRefresh: true,
  });
  assert.equal(later.snapshot?.updated, now + 601_000);
  assert.equal(later.snapshot?.reviews.find(({ key }) => key === "repo-5:5")?.requiredChecks, "no-failures");
  assert.deepEqual(
    later.snapshot?.reviews.map(({ key }) => key),
    menu.snapshot?.reviews.map(({ key }) => key),
  );
  const openMenu = (elapsed: number, freshPrefs: Prefs) =>
    refresh(folder, freshPrefs, false, {
      fetch: fetchExtra,
      clock: () => now + elapsed,
      reuseOverlappingRefresh: true,
    });
  const extraRequests = extras.length;
  const cleared = await openMenu(602_000, clearedPrefs);
  assert.equal(cleared.snapshot?.updated, now + 602_000);
  assert.deepEqual(
    cleared.snapshot?.reviews.map(({ key }) => key),
    ["repo-1:1"],
  );
  assert.equal(extras.length, extraRequests);
  const restored = await openMenu(603_000, configured);
  assert.equal(restored.snapshot?.updated, now + 603_000);
  assert.deepEqual(
    restored.snapshot?.reviews.map(({ key }) => key),
    menu.snapshot?.reviews.map(({ key }) => key),
  );
  assert.ok(extras.length > extraRequests);
  assert.deepEqual(
    await refresh(folder, configured, true, {
      fetch: () => assert.fail("opening the menu already fetched the new scope"),
      clock: () => now + 604_000,
      reuseOverlappingRefresh: true,
    }),
    readCachedSnapshot(folder, configured),
  );
});

test("opening the menu hides approvals from an old project-wide snapshot and refreshes it immediately", async (t) => {
  const folder = await folderFor(t);
  const store = new Store(folder);
  try {
    const tag = store.authTag(configure(prefs).scope, prefs.pat);
    assert.ok(tag);
    store.save("old-scope", tag, {
      snapshot: {
        ...withFailure,
        approvalQueueVersion: 1,
        rows: [
          ...withFailure.rows,
          { ...withFailure.rows[0], key: "approval:old", state: "Approval Requested", event: "approval" },
        ],
      },
      releaseProbe: now,
    });
  } finally {
    store.close();
  }
  assert.deepEqual(readCachedSnapshot(folder, prefs).snapshot?.rows, withFailure.rows);
  const { calls, fetcher } = mockAzure();
  const result = await refresh(folder, prefs, false, {
    fetch: fetcher,
    clock: () => now + 20_000,
    reuseOverlappingRefresh: true,
  });
  assert.equal(result.snapshot?.approvalQueueVersion, 2);
  assert.ok(calls.length > 0);
});

test("a refresh publishes the saved snapshot before the network responds", async (t) => {
  const folder = await folderFor(t);
  const { state, fetcher } = mockAzure();
  const first = await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now });
  assert.ok(first.snapshot);
  state.failed = true;
  const published: (Snapshot | undefined)[] = [];
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const next = refresh(folder, prefs, false, {
    fetch: async (request, init) => {
      await paused;
      return fetcher(request, init);
    },
    clock: () => now + 10_000,
    onCached: (snapshot) => published.push(snapshot),
  });
  try {
    assert.deepEqual(published, [first.snapshot]);
  } finally {
    resume();
    assert.equal((await next).snapshot?.updated, now + 10_000);
  }
});

test("partial refreshes retain a complete baseline and do not mark events seen", async (t) => {
  const folder = await folderFor(t);
  const { state, fetcher } = mockAzure();
  const run = (elapsed: number) => refresh(folder, prefs, false, { fetch: fetcher, clock: () => now + elapsed });
  const first = await run(0);
  assert.equal(first.snapshot?.updated, now);
  assert.deepEqual(first.events, []);
  state.failed = true;
  state.incomplete = true;
  const partial = await run(5_000);
  assert.deepEqual(partial.snapshot, first.snapshot);
  assert.match(partial.problem ?? "", /HTTP 503/u);
  assert.ok(!partial.problem?.includes(prefs.pat));
  assert.equal(partial.events, undefined);
  state.incomplete = false;
  assert.deepEqual(
    (await run(10_000)).events?.map((event) => event.kind),
    ["failed"],
  );
  state.failed = false;
  assert.deepEqual((await run(20_000)).events, []);
  state.failed = true;
  assert.deepEqual((await run(30_000)).events, []);
  assert.ok(!(await readFile(join(folder, "monitor-v1.sqlite"))).includes(prefs.pat));
});

test("NEW survives refreshes and time away, then expires five minutes after the menu is opened", async (t) => {
  const folder = await folderFor(t);
  const { fetcher, state } = mockAzure();
  const run = (time: number) => refresh(folder, prefs, false, { fetch: fetcher, clock: () => time });
  state.reviewVote = 0;
  assert.equal((await run(now)).snapshot?.newReviewKeys, undefined);

  state.reviewIds.push(2, 3);
  state.reviewVote = -5;
  const newKeys = ["repo:2", "repo:3"];
  assert.deepEqual((await run(now + 1_000)).snapshot?.newReviewKeys, newKeys);
  assert.deepEqual(readCachedSnapshot(folder, prefs).snapshot?.newReviewKeys, newKeys);

  state.reviewIds.push(4);
  state.incomplete = true;
  const partial = await run(now + 2_000);
  assert.match(partial.problem ?? "", /HTTP 503/u);
  assert.deepEqual(partial.snapshot?.newReviewKeys, newKeys);

  state.incomplete = false;
  assert.deepEqual((await run(now + 3_000)).snapshot?.newReviewKeys, [...newKeys, "repo:4"]);
  const refreshed = await run(now + 2 * 60 * 60_000);
  assert.equal(refreshed.snapshot?.reviews.length, 4);
  assert.deepEqual(refreshed.snapshot.newReviewKeys, [...newKeys, "repo:4"]);

  const openedAt = now + 2 * 60 * 60_000;
  const observed = await acknowledgeNewReviews(folder, prefs, undefined, () => openedAt);
  const expires = Object.fromEntries([...newKeys, "repo:4"].map((key) => [key, openedAt + 5 * 60_000]));
  assert.deepEqual(observed.snapshot?.newReviewExpires, expires);
  assert.deepEqual(
    (await acknowledgeNewReviews(folder, prefs, undefined, () => openedAt + 60_000)).snapshot?.newReviewExpires,
    expires,
  );
  assert.deepEqual((await run(openedAt + 60_000)).snapshot?.newReviewExpires, expires);
  assert.deepEqual(readCachedSnapshot(folder, prefs, openedAt + 5 * 60_000 - 1).snapshot?.newReviewKeys, [
    ...newKeys,
    "repo:4",
  ]);
  assert.equal(readCachedSnapshot(folder, prefs, openedAt + 5 * 60_000).snapshot?.newReviewKeys, undefined);
  state.incomplete = true;
  const failed = await run(openedAt + 5 * 60_000);
  assert.match(failed.problem ?? "", /HTTP 503/u);
  assert.equal(failed.snapshot?.newReviewKeys, undefined);
  state.incomplete = false;
  assert.equal((await run(openedAt + 6 * 60_000)).snapshot?.newReviewKeys, undefined);
});

test("PRs arriving during a menu refresh get their own grace period; opening a PR clears only its badge", async (t) => {
  const folder = await folderFor(t);
  const { fetcher, state } = mockAzure();
  state.reviewVote = 0;
  await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now });
  state.reviewIds.push(2);
  const first = await refresh(folder, prefs, false, {
    fetch: fetcher,
    clock: () => now + 1_000,
    observeNewReviews: true,
  });
  assert.equal(first.snapshot?.newReviewExpires?.["repo:2"], now + 301_000);
  state.reviewIds.push(3);
  const second = await refresh(folder, prefs, false, {
    fetch: fetcher,
    clock: () => now + 61_000,
    observeNewReviews: true,
  });
  assert.deepEqual(second.snapshot?.newReviewExpires, { "repo:2": now + 301_000, "repo:3": now + 361_000 });
  const opened = await acknowledgeNewReviews(folder, prefs, "repo:2", () => now + 62_000);
  assert.deepEqual(opened.snapshot?.newReviewKeys, ["repo:3"]);
  assert.deepEqual(opened.snapshot?.newReviewExpires, { "repo:3": now + 361_000 });
  const synced = await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now + 63_000 });
  assert.deepEqual(synced.snapshot?.newReviewKeys, ["repo:3"]);
  state.reviewIds = [1, 2];
  const removed = await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now + 64_000 });
  assert.equal(removed.snapshot?.newReviewKeys, undefined);
  state.reviewIds.push(3);
  const returned = await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now + 65_000 });
  assert.deepEqual(returned.snapshot?.newReviewKeys, ["repo:3"]);
  assert.equal(returned.snapshot?.newReviewExpires?.["repo:3"], undefined);
});

test("badge acknowledgements wait for an overlapping refresh and cannot use different credentials", async (t) => {
  const folder = await folderFor(t);
  const { fetcher, state } = mockAzure();
  state.reviewVote = 0;
  await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now });
  state.reviewIds.push(2);
  const paused = pauseFetch(fetcher);
  const syncing = refresh(folder, prefs, false, { fetch: paused.fetcher, clock: () => now + 1_000 });
  await paused.entered;
  const opening = acknowledgeNewReviews(folder, prefs, "repo:2", () => now + 2_000);
  paused.release();
  assert.deepEqual((await syncing).snapshot?.newReviewKeys, ["repo:2"]);
  assert.equal((await opening).snapshot?.newReviewKeys, undefined);
  assert.equal(readCachedSnapshot(folder, prefs).snapshot?.newReviewKeys, undefined);
  const changed = await acknowledgeNewReviews(folder, { ...prefs, pat: "other-fake-pat" });
  assert.equal(changed.snapshot, undefined);
});

test("expiry only removes due badges and never mutates the saved snapshot", () => {
  const snapshot = {
    ...initial,
    newReviewKeys: ["unseen", "expired", "remaining"],
    newReviewExpires: { expired: now, remaining: now + 1 },
  };
  assert.deepEqual(expireNewReviews(snapshot, now).newReviewKeys, ["unseen", "remaining"]);
  assert.deepEqual(expireNewReviews(snapshot, now).newReviewExpires, { remaining: now + 1 });
  assert.deepEqual(snapshot.newReviewKeys, ["unseen", "expired", "remaining"]);
});

test("changed or rejected credentials never expose the prior credential's cached snapshot", async (t) => {
  const folder = await folderFor(t);
  const { state, fetcher } = mockAzure();
  assert.ok((await refresh(folder, prefs, false, { fetch: fetcher })).snapshot);
  state.forbidden = true;
  const changed = { ...prefs, pat: "different-fake-pat" };
  assert.equal(readCachedSnapshot(folder, changed).snapshot, undefined);
  const published: (Snapshot | undefined)[] = [];
  const onCached = (snapshot: Snapshot | undefined) => published.push(snapshot);
  assert.equal((await refresh(folder, changed, true, { fetch: fetcher, onCached })).snapshot, undefined);
  assert.equal((await refresh(folder, prefs, false, { fetch: fetcher })).snapshot, undefined);
  assert.equal(readCachedSnapshot(folder, prefs).snapshot, undefined);
  assert.equal((await refresh(folder, prefs, true, { fetch: fetcher, onCached })).snapshot, undefined);
  assert.deepEqual(published, [undefined, undefined]);
});

test("menu opens reuse the overlapping refresh instead of polling again or reporting a lock error", async (t) => {
  const folder = await folderFor(t);
  const { fetcher, state } = mockAzure();
  state.reviewVote = 0;
  const baseline = await refresh(folder, prefs, false, { fetch: fetcher, clock: () => now });
  assert.ok(baseline.snapshot);
  state.failed = true;
  state.reviewIds.push(2);
  const paused = pauseFetch(fetcher);
  let time = now + 500;
  const first = refresh(folder, prefs, false, {
    fetch: paused.fetcher,
    clock: () => time,
  });
  await paused.entered;
  time = now + 1_000;
  const published: (Snapshot | undefined)[] = [];
  const openMenu = () =>
    refresh(folder, prefs, false, {
      fetch: () => assert.fail("the menu should reuse the winning refresh"),
      clock: () => time,
      onCached: (snapshot) => published.push(snapshot),
      reuseOverlappingRefresh: true,
      observeNewReviews: true,
    });
  const opening = [openMenu(), openMenu()];
  time = now + 2_000;
  paused.release();
  const winner = await first;
  assert.ok(winner.snapshot);
  assert.deepEqual(
    winner.events?.map(({ kind }) => kind),
    ["direct", "failed"],
  );
  assert.deepEqual(published, [baseline.snapshot, baseline.snapshot]);
  const results = await Promise.all(opening);
  const committed = readCachedSnapshot(folder, prefs, time);
  assert.equal(committed.snapshot?.updated, winner.snapshot.updated);
  assert.deepEqual(committed.snapshot?.newReviewExpires, { "repo:2": time + 300_000 });
  assert.deepEqual(results, [committed, committed]);
});
