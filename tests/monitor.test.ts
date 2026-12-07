import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { configure, type Prefs } from "../src/config.ts";
import { eventsIn, refresh, Store, transitions, type Snapshot } from "../src/monitor.ts";

const prefs: Prefs = {
  platform: "services",
  organization: "test",
  project: "Test Project",
  pat: "demo-fake-pat-only-for-local-tests",
};
const guid = "bc66aab0-b637-4339-b269-92bf1d5a81fa";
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
  assert.deepEqual(a, b);
  const c = eventsIn({ ...withFailure, rows: withFailure.rows.map((row) => ({ ...row, event: "canceled" })) });
  assert.notEqual(a[0].fingerprint, c[0].fingerprint);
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
  const state = { failed: false, incomplete: false, forbidden: false };
  const fetcher: typeof fetch = async (resource) => {
    const url = new URL(String(resource));
    calls.push(url);
    if (url.pathname.endsWith("connectionData")) {
      return state.forbidden ? Response.json({}, { status: 401 }) : Response.json({ authenticatedUser: { id: guid } });
    }
    if (url.pathname.endsWith("identities")) return Response.json({ value: [{ id: guid, memberOf: [] }] });
    if (url.pathname.includes("graph/descriptors")) return Response.json({}, { status: 404 });
    if (url.pathname.endsWith("build/definitions"))
      return Response.json({ value: [{ id: 1, name: "Continuous Integration" }] });
    if (url.pathname.endsWith("build/builds")) {
      if (state.incomplete) return Response.json({ message: prefs.pat }, { status: 503 });
      if (url.searchParams.get("statusFilter") === "completed" && state.failed) {
        return Response.json({
          value: [
            {
              id: 2,
              definition: { id: 1, name: "Continuous Integration" },
              status: "completed",
              result: "failed",
              finishTime: finish,
            },
          ],
        });
      }
      return Response.json({ value: [] });
    }
    if (url.pathname.includes("environments") || url.hostname.startsWith("vsrm.")) {
      return Response.json({}, { status: 403 });
    }
    return Response.json({ value: [] });
  };
  return { calls, state, fetcher };
}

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

test("changed or rejected credentials never expose the prior credential's cached snapshot", async (t) => {
  const folder = await folderFor(t);
  const { state, fetcher } = mockAzure();
  assert.ok((await refresh(folder, prefs, false, { fetch: fetcher })).snapshot);
  state.forbidden = true;
  assert.equal(
    (await refresh(folder, { ...prefs, pat: "different-fake-pat" }, true, { fetch: fetcher })).snapshot,
    undefined,
  );
  assert.equal((await refresh(folder, prefs, false, { fetch: fetcher })).snapshot, undefined);
  assert.equal((await refresh(folder, prefs, true, { fetch: fetcher })).snapshot, undefined);
});

test("refresh lock prevents two commands from polling simultaneously", async (t) => {
  const folder = await folderFor(t);
  const { fetcher } = mockAzure();
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  const locked = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const first = refresh(folder, prefs, false, {
    fetch: async (request, init) => {
      entered();
      await paused;
      return fetcher(request, init);
    },
  });
  await locked;
  try {
    assert.match((await refresh(folder, prefs, false, { fetch: fetcher })).problem ?? "", /Another command/u);
  } finally {
    release();
    assert.ok((await first).snapshot);
  }
});
