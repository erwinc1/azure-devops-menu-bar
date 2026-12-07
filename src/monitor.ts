import { createHmac, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Azure, ApiError } from "./azure/http.ts";
import { currentUser, memberships, normalizeId, reviews, type Memberships, type Review } from "./azure/reviews.ts";
import { pipelines, requestSignature, type PipelineData } from "./azure/pipelines.ts";
import { configure, digest, type EventKind, type Prefs, UserError } from "./config.ts";

export interface Snapshot extends PipelineData {
  updated: number;
  reviews: Review[];
  projectUrl: string;
}

interface Event {
  fingerprint: string;
  kind: EventKind;
  source?: "approvals" | "release";
  finishedAt?: string;
}

export interface Result {
  snapshot?: Snapshot;
  problem?: string;
  events?: Event[];
}

export function eventsIn(snapshot: Snapshot): Event[] {
  return [
    ...snapshot.reviews.flatMap((pr) =>
      pr.assignments.map((a) => ({
        kind: a.kind,
        fingerprint: digest(JSON.stringify([a.kind, pr.key, a.key])),
      })),
    ),
    ...snapshot.rows.flatMap((row): Event[] =>
      row.event
        ? [
            {
              kind: row.event,
              fingerprint: requestSignature(row),
              source: row.key.startsWith("approval:")
                ? "approvals"
                : /^(classic-|release:)/u.test(row.key)
                  ? "release"
                  : undefined,
              finishedAt: ["failed", "succeeded", "canceled"].includes(row.event) ? row.finishedAt : undefined,
            },
          ]
        : [],
    ),
  ];
}

export function transitions(
  before: Snapshot | undefined,
  after: Snapshot,
  remember: (fingerprint: string) => boolean,
  enabled: Record<EventKind, boolean>,
) {
  const prior = new Set(before ? eventsIn(before).map((event) => event.fingerprint) : []);
  return eventsIn(after).filter((event) => {
    const isNew = remember(event.fingerprint);
    if (!isNew || !before || prior.has(event.fingerprint) || !enabled[event.kind]) return false;
    if (event.source && before[event.source] !== "available") return false;
    if (event.finishedAt && Date.parse(event.finishedAt) < before.updated - 120_000) return false;
    return true;
  });
}

interface Stored {
  snapshot: Snapshot;
  releaseProbe: number;
}

interface GroupCache {
  expires: number;
  value: Memberships;
}

export class Store {
  readonly #db: DatabaseSync;

  constructor(folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, "monitor-v1.sqlite");
    closeSync(openSync(path, "a", 0o600));
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout=0;
        CREATE TABLE IF NOT EXISTS snapshots (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS auth (tag TEXT PRIMARY KEY, scope TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memberships (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS seen (scope TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(scope, fingerprint));
        CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  begin() {
    this.#db.exec("BEGIN IMMEDIATE");
  }

  finish(commit: boolean) {
    this.#db.exec(commit ? "COMMIT" : "ROLLBACK");
  }

  startRefresh() {
    this.#db.exec("SAVEPOINT refresh_data");
  }

  rejectCredential(tag: string) {
    this.#db.exec("ROLLBACK TO SAVEPOINT refresh_data");
    this.#db.prepare("DELETE FROM auth WHERE tag = ?").run(tag);
  }

  authTag(scope: string, pat: string, create = true) {
    const existing = this.#db.prepare("SELECT value FROM settings WHERE name = 'binding'").get();
    if (!existing && !create) return undefined;
    const key = typeof existing?.value === "string" ? existing.value : randomBytes(32).toString("hex");
    if (!existing) this.#db.prepare("INSERT INTO settings VALUES ('binding', ?)").run(key);
    return createHmac("sha256", Buffer.from(key, "hex"))
      .update(JSON.stringify([scope, pat]))
      .digest("hex");
  }

  #read<T>(table: "snapshots" | "memberships", key: string): T | undefined {
    const row = this.#db.prepare(`SELECT data FROM ${table} WHERE scope = ?`).get(key);
    return typeof row?.data === "string" ? (JSON.parse(row.data) as T) : undefined;
  }

  cached(tag: string) {
    const binding = this.#db.prepare("SELECT scope FROM auth WHERE tag = ?").get(tag);
    return typeof binding?.scope === "string" ? this.snapshot(binding.scope) : undefined;
  }

  snapshot(scope: string) {
    return this.#read<Stored>("snapshots", scope);
  }

  groups(scope: string) {
    return this.#read<GroupCache>("memberships", scope);
  }

  saveGroups(scope: string, value: GroupCache) {
    this.#db.prepare("INSERT OR REPLACE INTO memberships VALUES (?, ?)").run(scope, JSON.stringify(value));
  }

  save(scope: string, tag: string, value: Stored) {
    this.#db.prepare("INSERT OR REPLACE INTO snapshots VALUES (?, ?)").run(scope, JSON.stringify(value));
    this.#db.prepare("INSERT OR REPLACE INTO auth VALUES (?, ?)").run(tag, scope);
  }

  remember(scope: string, fingerprint: string) {
    return Number(this.#db.prepare("INSERT OR IGNORE INTO seen VALUES (?, ?)").run(scope, fingerprint).changes) === 1;
  }
}

const busy = (error: unknown) =>
  error instanceof Error && "errcode" in error && (error.errcode === 5 || error.errcode === 6);

export async function refresh(
  folder: string,
  prefs: Prefs,
  scheduled: boolean,
  options: { fetch?: typeof fetch; clock?: () => number } = {},
): Promise<Result> {
  let store: Store | undefined;
  let transaction = false;
  let fallback: Snapshot | undefined;
  let tag: string | undefined;
  const clock = options.clock ?? Date.now;
  try {
    const { pat, ...config } = configure(prefs);
    store = new Store(folder);
    try {
      store.begin();
    } catch (error) {
      if (!busy(error)) throw error;
      const tag = store.authTag(config.scope, pat, false);
      return {
        snapshot: tag ? store.cached(tag)?.snapshot : undefined,
        problem: "Another command is refreshing. Try again shortly.",
      };
    }
    transaction = true;
    tag = store.authTag(config.scope, pat);
    if (!tag) throw new UserError("Could not establish the local credential binding.");
    const cached = store.cached(tag);
    fallback = cached?.snapshot;
    const start = clock();
    const elapsed = start - (cached?.snapshot.updated ?? 0);
    if (scheduled && cached && elapsed >= 0 && elapsed < config.refreshMs) return { snapshot: cached.snapshot };
    store.startRefresh();
    const api = new Azure(config, pat, options);
    const authenticated = await currentUser(api);
    const userKey = digest(JSON.stringify([config.platform, config.hosts.core, normalizeId(authenticated.id)]));
    const scope = digest(JSON.stringify([config.scope, userKey]));
    const prior = store.snapshot(scope);
    fallback = cached ? prior?.snapshot : undefined;
    const cachedGroups = store.groups(userKey);
    let groupData: Memberships;
    if (cachedGroups && cached && cachedGroups.expires > start && cachedGroups.expires - start <= 30 * 60_000) {
      groupData = cachedGroups.value;
    } else {
      groupData = await memberships(api, authenticated);
      store.saveGroups(userKey, { expires: start + 30 * 60_000, value: groupData });
    }
    const reviewData = await reviews(api, groupData);
    const sinceProbe = start - (prior?.releaseProbe ?? 0);
    const skipRelease = Boolean(
      scheduled && cached && prior?.snapshot.release === "unavailable" && sinceProbe >= 0 && sinceProbe < 86_400_000,
    );
    const pipelineData = await pipelines(api, start, skipRelease);
    const snapshot: Snapshot = {
      ...pipelineData,
      updated: clock(),
      reviews: reviewData,
      projectUrl: config.projectRoot,
    };
    const connectionUnchanged = cached !== undefined;
    const events = transitions(
      connectionUnchanged ? prior?.snapshot : undefined,
      snapshot,
      (fingerprint) => store!.remember(scope, fingerprint),
      config.notifications,
    );
    store.save(scope, tag, { snapshot, releaseProbe: skipRelease ? (prior?.releaseProbe ?? start) : start });
    store.finish(true);
    transaction = false;
    return { snapshot, events };
  } catch (error) {
    if (busy(error)) return { problem: "Another command is refreshing. Try again shortly." };
    if (error instanceof ApiError && [401, 403].includes(error.status)) {
      fallback = undefined;
      // Revoke cache access without committing other partial refresh writes.
      if (store && transaction && tag) {
        store.rejectCredential(tag);
        store.finish(true);
        transaction = false;
      }
    }
    return {
      snapshot: fallback,
      problem: error instanceof UserError ? error.message : "Local monitor state could not be read or saved.",
    };
  } finally {
    if (store) {
      try {
        if (transaction) store.finish(false);
      } finally {
        store.close();
      }
    }
  }
}
