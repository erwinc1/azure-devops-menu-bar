import assert from "node:assert/strict";
import { test } from "node:test";
import { configure } from "../src/config.ts";
import { prefs, server } from "./helpers/azure.ts";

test("Services configuration separates Core, Graph, and Release hosts", () => {
  const { hosts, projectRoot, notifications } = configure(prefs);
  assert.deepEqual(hosts, {
    core: "https://dev.azure.com/sample",
    identity: "https://vssps.dev.azure.com/sample",
    release: "https://vsrm.dev.azure.com/sample",
  });
  assert.equal(projectRoot, "https://dev.azure.com/sample/Project%20Atlas");
  assert.equal(notifications.succeeded, false);
  assert.equal(notifications.canceled, false);
  assert.equal(notifications.approval, true);
});

test("background refresh defaults to one minute and preserves explicit intervals", () => {
  assert.equal(configure(prefs).refreshMs, 60_000);
  for (const minutes of ["1", "5", "10", "20", "30", "60"] as const) {
    assert.equal(configure({ ...prefs, refreshMinutes: minutes }).refreshMs, Number(minutes) * 60_000);
  }
});

test("Server preserves virtual directory, port, and collection and rejects unsafe preference URLs", () => {
  const configured = configure({ ...server, organization: "Default Collection" });
  assert.equal(configured.projectRoot, "https://devops.example.test:8443/tfs/Default%20Collection/Project%20Atlas");
  assert.equal(configured.hosts.core, configured.hosts.release);
  assert.throws(() => configure({ ...server, baseUrl: "http://devops.example.test/tfs" }), /HTTPS/u);
  assert.throws(() => configure({ ...server, baseUrl: "https://user:pass@devops.example.test/" }), /credentials/u);
  assert.throws(() => configure({ ...server, project: "../oops" }), /valid URL segment/u);
});

test("PR-only projects are deduplicated, scoped to the same organization, and independently cacheable", () => {
  const config = configure({ ...prefs, prOnlyProjects: "Extra Project, project atlas, Other, extra project " });
  const reordered = configure({ ...prefs, prOnlyProjects: "Other, Extra Project" });
  assert.deepEqual(config.prOnlyProjects, ["extra project", "Other"]);
  assert.equal(config.scope, configure(prefs).scope);
  assert.equal(config.snapshotScope, reordered.snapshotScope);
  assert.notEqual(config.snapshotScope, config.scope);
  assert.throws(() => configure({ ...prefs, prOnlyProjects: "https://other.example.test" }), /valid URL segment/u);
  assert.throws(() => configure({ ...prefs, prOnlyProjects: prefs.pat }), /only in the Personal Access Token/u);
});
