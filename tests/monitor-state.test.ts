import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { configure } from "../src/config.ts";
import { expireNewReviews } from "../src/monitor/badges.ts";
import { eventsIn, transitions } from "../src/monitor/events.ts";
import { Store, storeFile } from "../src/monitor/store.ts";
import type { Snapshot } from "../src/monitor/types.ts";
import { prefs, guid, now, finish, initial, withFailure, folderFor } from "./helpers/monitor.ts";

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

test("closing an unfinished transaction preserves committed snapshots and rolls back every pending table", async (t) => {
  const folder = await folderFor(t);
  const writer = new Store(folder);
  writer.begin();
  writer.save("scope", "authorized", { snapshot: initial, releaseProbe: now });
  writer.finish(true);
  writer.begin();
  writer.startRefresh();
  writer.save("scope", "pending-authorization", { snapshot: withFailure, releaseProbe: now });
  writer.saveGroups("account", { expires: now + 1000, value: { user: { id: guid }, groups: [] } });
  writer.remember("scope", "pending-event");
  writer.close();
  const reader = new Store(folder);
  try {
    assert.deepEqual(reader.snapshot("scope")?.snapshot, initial);
    assert.deepEqual(reader.cached("authorized")?.snapshot, initial);
    assert.equal(reader.cached("pending-authorization"), undefined);
    assert.equal(reader.groups("account"), undefined);
    assert.equal(reader.remember("scope", "pending-event"), true);
    reader.begin();
    reader.save("scope", "authorized", { snapshot: withFailure, releaseProbe: now });
    reader.finish(true);
  } finally {
    reader.close();
  }
  const reopened = new Store(folder, { readOnly: true });
  try {
    assert.deepEqual(reopened.cached("authorized")?.snapshot, withFailure);
  } finally {
    reopened.close();
  }
});

test("credential rejection commits only revocation and preserves the previous complete refresh", async (t) => {
  const folder = await folderFor(t);
  const writer = new Store(folder);
  writer.begin();
  writer.save("scope", "rejected", { snapshot: initial, releaseProbe: now });
  writer.save("scope", "valid", { snapshot: initial, releaseProbe: now });
  writer.finish(true);
  writer.begin();
  writer.startRefresh();
  writer.save("scope", "pending", { snapshot: withFailure, releaseProbe: now });
  writer.saveGroups("account", { expires: now + 1000, value: { user: { id: guid }, groups: [] } });
  writer.remember("scope", "pending-event");
  writer.rejectCredential("rejected");
  writer.finish(true);
  writer.close();
  const reader = new Store(folder);
  try {
    assert.equal(reader.cached("rejected"), undefined);
    assert.equal(reader.cached("pending"), undefined);
    assert.deepEqual(reader.cached("valid")?.snapshot, initial);
    assert.equal(reader.groups("account"), undefined);
    assert.equal(reader.remember("scope", "pending-event"), true);
  } finally {
    reader.close();
  }
});

test("a failed busy begin can close without rolling back another connection", async (t) => {
  const folder = await folderFor(t);
  const owner = new Store(folder);
  const contender = new Store(folder);
  owner.begin();
  try {
    owner.save("scope", "authorized", { snapshot: initial, releaseProbe: now });
    assert.throws(() => contender.begin(), /locked|busy/iu);
    assert.doesNotThrow(() => contender.close());
    owner.finish(true);
  } finally {
    owner.close();
  }
  const reader = new Store(folder, { readOnly: true });
  try {
    assert.deepEqual(reader.cached("authorized")?.snapshot, initial);
  } finally {
    reader.close();
  }
});

test("read-only cached access closes without modifying the database", async (t) => {
  const folder = await folderFor(t);
  const writer = new Store(folder);
  writer.save("scope", "authorized", { snapshot: initial, releaseProbe: now });
  writer.close();
  const before = await readFile(join(folder, storeFile));
  const reader = new Store(folder, { readOnly: true });
  try {
    assert.deepEqual(reader.cached("authorized")?.snapshot, initial);
  } finally {
    reader.close();
  }
  assert.deepEqual(await readFile(join(folder, storeFile)), before);
});

test("a failed commit keeps transaction ownership until close rolls back and releases the connection", async (t) => {
  const folder = await folderFor(t);
  const writer = new Store(folder);
  writer.begin();
  writer.save("scope", "pending", { snapshot: withFailure, releaseProbe: now });
  const failure = new Error("Injected commit failure");
  const finish = Store.prototype.finish;
  t.mock.method(Store.prototype, "finish", function (this: Store, commit: boolean) {
    if (commit) throw failure;
    return finish.call(this, commit);
  });
  assert.throws(
    () => writer.finish(true),
    (error) => error === failure,
  );
  assert.equal(writer.inTransaction, true);
  writer.close();
  assert.equal(writer.inTransaction, false);
  assert.throws(() => writer.snapshot("scope"), /not open|closed/iu);
  const reader = new Store(folder);
  try {
    assert.equal(reader.cached("pending"), undefined);
  } finally {
    reader.close();
  }
});

test("a rollback failure still closes the connection and surfaces the original cleanup error", async (t) => {
  const folder = await folderFor(t);
  const writer = new Store(folder);
  writer.begin();
  writer.save("scope", "pending", { snapshot: withFailure, releaseProbe: now });
  const failure = new Error("Injected rollback failure");
  t.mock.method(Store.prototype, "finish", () => {
    throw failure;
  });
  assert.throws(
    () => writer.close(),
    (error) => error === failure,
  );
  assert.equal(writer.inTransaction, false);
  assert.throws(() => writer.snapshot("scope"), /not open|closed/iu);
  const reader = new Store(folder);
  try {
    assert.equal(reader.cached("pending"), undefined);
  } finally {
    reader.close();
  }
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
