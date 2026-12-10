import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { type Prefs } from "../../src/config.ts";
import { type Snapshot } from "../../src/monitor.ts";

export const prefs: Prefs = {
  platform: "services",
  organization: "test",
  project: "Test Project",
  pat: "demo-fake-pat-only-for-local-tests",
};

export const guid = "bc66aab0-b637-4339-b269-92bf1d5a81fa";

export const approvalId = "bc66aab0-b637-4339-b269-92bf1d5a81fb";

export const now = Date.parse("2026-12-07T13:00:00.000Z");

export const finish = new Date(now + 5_000).toISOString();

export const initial: Snapshot = {
  rows: [],
  reviews: [],
  notes: [],
  approvals: "available",
  environments: "available",
  release: "unavailable",
  updated: now,
  projectUrl: "https://example.test",
};

export const withFailure: Snapshot = {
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

export async function folderFor(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "azure-devops-monitor-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
