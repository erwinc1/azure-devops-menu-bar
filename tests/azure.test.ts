import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { ApiError, Azure, mapBounded } from "../src/azure/http.ts";
import { classicReleases, classify, pipelines, runRequests, type PipelineRow } from "../src/azure/pipelines.ts";
import { currentUser, identityKeys, matchReviews, memberships, reviews } from "../src/azure/reviews.ts";
import { configure, type Prefs } from "../src/config.ts";

export const prefs: Prefs = {
  platform: "services",
  organization: "sample",
  project: "Project Atlas",
  pat: "unit-test-only-not-a-real-token",
};
export const guid = "ec29f62a-190a-413f-b50d-291906fb6aa0";
export const group1 = "163b601d-f96c-4e7a-a813-b331ce3d31aa";
export const group2 = "57db886f-3f41-4ab4-a239-cc229414c09d";
export const now = Date.parse("2026-12-07T12:00:00Z");
export const json = (data: unknown, status = 200, headers = {}) => Response.json(data, { status, headers });
export const collection = (value: unknown[] = [], headers = {}) => json({ value }, 200, headers);
export function transport(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (input, init) => Promise.resolve(handler(new URL(String(input)), init));
}
const server = { ...prefs, platform: "server", baseUrl: "https://devops.example.test:8443/tfs/" };
function client(fetch: typeof globalThis.fetch, target = prefs) {
  const { pat, ...config } = configure(target);
  return new Azure(config, pat, { fetch });
}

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

test("Server preserves virtual directory, port, and collection and rejects unsafe preference URLs", () => {
  const configured = configure({ ...server, organization: "Default Collection" });
  assert.equal(configured.projectRoot, "https://devops.example.test:8443/tfs/Default%20Collection/Project%20Atlas");
  assert.equal(configured.hosts.core, configured.hosts.release);
  assert.throws(() => configure({ ...server, baseUrl: "http://devops.example.test/tfs" }), /HTTPS/u);
  assert.throws(() => configure({ ...server, baseUrl: "https://user:pass@devops.example.test/" }), /credentials/u);
  assert.throws(() => configure({ ...server, project: "../oops" }), /valid URL segment/u);
});

test("version incompatibility retries and remembers a working version; permission failures don't retry", async () => {
  const seen: (string | null)[] = [];
  const api = client(
    transport((url) => {
      const version = url.searchParams.get("api-version");
      seen.push(version);
      if (version === "9.2") return json({ typeKey: "VssVersionNotSupportedException" }, 400);
      return json({ state: "ok" });
    }),
    { ...server, apiVersions: "build=9.2" },
  );
  assert.deepEqual((await api.get("build", "test", z.object({ state: z.string() }))).data, { state: "ok" });
  assert.deepEqual(seen, ["9.2", "7.0"]);
  let denied = 0;
  await assert.rejects(
    client(transport(() => (denied++, json({}, 403)))).get("build", "test", z.object({})),
    (error: ApiError) => error.status === 403,
  );
  assert.equal(denied, 1);
});

test("version discovery is reused within a refresh", async () => {
  const seen: (string | null)[] = [];
  const api = client(
    transport((url) => {
      const version = url.searchParams.get("api-version");
      seen.push(version);
      return version === "7.1" ? json({ typeKey: "VssResourceVersionNotSupportedException" }, 400) : json({});
    }),
  );
  await api.get("build", "one", z.object({}));
  await api.get("build", "two", z.object({}));
  assert.deepEqual(seen, ["7.1", "7.0", "7.0"]);
});

test("transport is GET-only, refuses redirects, and redacts PATs from server and network errors", async () => {
  let requests = 0;
  const api = client(
    transport((url, init) => {
      requests++;
      assert.equal(url.hostname, "dev.azure.com");
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "manual");
      assert.match(String(new Headers(init?.headers).get("authorization")), /^Basic /u);
      return new Response(null, { status: 302, headers: { location: "https://external.example.test" } });
    }),
  );
  await assert.rejects(api.get("build", "test", z.object({})), /redirects are blocked/u);
  assert.equal(requests, 1);
  for (const fetch of [
    transport(() => json({ message: prefs.pat }, 400)),
    transport(() => json({ title: prefs.pat })),
    transport(() => {
      throw new Error(prefs.pat);
    }),
  ]) {
    await assert.rejects(client(fetch).get("build", "test", z.object({ title: z.string() })), (error: Error) => {
      assert.ok(!String(error.stack).includes(prefs.pat));
      return true;
    });
  }
});

test("token and offset pagination, including Azure returning fewer results than requested", async () => {
  const tokenApi = client(
    transport((url) =>
      url.searchParams.has("continuationToken")
        ? collection(["B"])
        : collection(["A"], { "x-ms-continuationtoken": "two&part" }),
    ),
  );
  assert.deepEqual(await tokenApi.list("build", "items", z.string(), { paging: "token" }), ["A", "B"]);
  const offsetApi = client(
    transport((url) => {
      const skip = url.searchParams.get("$skip");
      return collection(skip === "0" ? ["A"] : skip === "1" ? ["B"] : []);
    }),
  );
  assert.deepEqual(await offsetApi.list("git", "items", z.string(), { paging: "offset" }), ["A", "B"]);
  await assert.rejects(
    client(transport(() => collection(["A"], { "x-ms-continuationtoken": "loop" }))).list(
      "build",
      "items",
      z.string(),
      { paging: "token" },
    ),
    /repeated continuation token/u,
  );
});

test("concurrency is bounded and output ordering is deterministic", async () => {
  let inflight = 0;
  let peak = 0;
  const output = await mapBounded(
    [1, 2, 3, 4, 5],
    async (index) => {
      peak = Math.max(peak, ++inflight);
      await new Promise((resolve) => setTimeout(resolve, 8 - index));
      inflight--;
      return index * 2;
    },
    2,
  );
  assert.equal(peak, 2);
  assert.deepEqual(output, [2, 4, 6, 8, 10]);
});

test("identity normalization preserves case-sensitive Graph payloads and normalizes GUIDs and legacy aliases", () => {
  assert.deepEqual(
    identityKeys({
      id: `{${guid.toUpperCase()}}`,
      subjectDescriptor: "aad.MixedCase",
      descriptor: { identityType: "Microsoft.TeamFoundation.Identity", identifier: "S-123" },
    }),
    [`id:${guid}`, "graph:aad.MixedCase", "legacy:microsoft.teamfoundation.identity;s-123"],
  );
  assert.notDeepEqual(identityKeys({ descriptor: "aad.MixedCase" }), identityKeys({ descriptor: "aad.mixedcase" }));
});

test("transitive Graph memberships resolve storage keys, handle loops and match independent reviewer identities", async () => {
  const lookedUp: string[] = [];
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("connectionData"))
        return json({ authenticatedUser: { id: guid }, authorizedUser: { id: group1 } });
      if (url.searchParams.has("identityIds")) return collection([{ id: guid, subjectDescriptor: "aad.User" }]);
      if (url.searchParams.has("subjectDescriptors"))
        return collection([
          { id: group1, subjectDescriptor: "vssgp.Direct", displayName: "Build Reviewers" },
          { id: group2, subjectDescriptor: "vssgp.Indirect", displayName: "Engineering Reviewers" },
        ]);
      const key = url.pathname.split("/").at(-1)!;
      lookedUp.push(key);
      const parent = key === "aad.User" ? "vssgp.Direct" : key === "vssgp.Direct" ? "vssgp.Indirect" : "vssgp.Direct";
      return collection([{ containerDescriptor: parent }]);
    }),
  );
  const user = await currentUser(api);
  assert.equal(user.id, guid);
  const data = await memberships(api, user);
  assert.deepEqual(
    data.groups.map((group) => group.id),
    [group1, group2],
  );
  assert.deepEqual(lookedUp, ["aad.User", "vssgp.Direct", "vssgp.Indirect"]);
});

test("Server walks nested legacy Identity memberships in batches", async () => {
  const api = client(
    transport((url) => {
      assert.equal(url.hostname, "devops.example.test");
      if (url.searchParams.has("identityIds")) return collection([{ id: guid, memberOf: ["SID;alpha"] }]);
      if (url.searchParams.get("descriptors") === "SID;alpha") {
        return collection([
          { id: group1, descriptor: { identityType: "SID", identifier: "alpha" }, memberOf: ["SID;beta"] },
        ]);
      }
      return collection([{ id: group2, descriptor: "SID;beta", memberOf: ["sid;ALPHA"] }]);
    }),
    server,
  );
  assert.deepEqual(
    (await memberships(api, { id: guid })).groups.map((group) => group.id),
    [group1, group2],
  );
});

const candidate = {
  pullRequestId: 31,
  repository: { id: group1, name: "Relay" },
  creationDate: "2026-12-07T11:00:00Z",
  title: "Example",
  status: "active",
};

test("direct/group required and optional assignments, votes, deduplication, and author-only exclusion", () => {
  const result = matchReviews(
    [
      { ...candidate, reviewers: [{ id: guid, isRequired: true, vote: 10 }] },
      { ...candidate, reviewers: [{ descriptor: "vssgp.Group", isRequired: false, vote: -5 }] },
      { ...candidate, pullRequestId: 32, createdBy: { id: guid }, reviewers: [] },
      {
        ...candidate,
        pullRequestId: 33,
        createdBy: { id: guid },
        reviewers: [
          { id: guid, vote: 0 },
          { id: group2, isRequired: true },
        ],
      },
      { ...candidate, pullRequestId: 34, status: "completed", reviewers: [{ id: guid }] },
    ],
    {
      user: { id: guid },
      groups: [{ id: group2, subjectDescriptor: "vssgp.Group", displayName: "Core Reviewers" }],
    },
    configure(prefs).projectRoot,
  );
  assert.equal(result.length, 2);
  assert.deepEqual(
    result[0].assignments.map((a) => [a.kind, a.required, a.vote]),
    [
      ["direct", true, 10],
      ["group", false, -5],
    ],
  );
  assert.equal(result[0].assignments[1].name, "Core Reviewers");
  assert.deepEqual(
    result[1].assignments.map((a) => [a.kind, a.required]),
    [
      ["direct", false],
      ["group", true],
    ],
  );
  assert.match(result[0].url, /\/_git\/[^/]+\/pullrequest\/31$/u);
});

test("PRs prefer the project reviewer query, then project candidates or bounded Server repository reads", async () => {
  const requests: URL[] = [];
  const api = client(
    transport((url) => {
      requests.push(url);
      if (url.pathname.endsWith("/git/pullrequests")) return json({}, 404);
      if (url.pathname.endsWith("repositories")) return collection([candidate.repository]);
      return collection(url.searchParams.get("$skip") === "0" ? [{ ...candidate, reviewers: [{ id: group2 }] }] : []);
    }),
    server,
  );
  assert.equal((await reviews(api, { user: { id: guid }, groups: [{ id: group2 }] })).length, 1);
  assert.equal(requests[0].searchParams.get("searchCriteria.reviewerId"), guid);
  assert.equal(requests[1].searchParams.get("searchCriteria.reviewerId"), null);
  assert.match(requests.at(-1)!.pathname, /repositories\/.+\/pullrequests$/u);
});

test("build and deployment status classification does not confuse partial, canceling, and canceled", () => {
  assert.equal(classify("inProgress"), "Running");
  assert.equal(classify("cancelling", "none"), "Cancellation Requested");
  assert.equal(classify("completed", "canceled"), "Canceled");
  assert.equal(classify("completed", "failed"), "Failed");
  assert.equal(classify("completed", "succeeded"), "Succeeded");
  assert.equal(classify("completed", "partiallySucceeded"), "Partially Succeeded");
  assert.equal(classify("postponed"), "Queued");
});

test("manual tasks require a current in-progress attempt and resource authorization is explicitly inferred", () => {
  const row: PipelineRow = {
    key: "build:100",
    pipeline: "CI",
    title: "CI #100",
    kind: "Run",
    state: "Running",
    url: "https://example.test",
  };
  const requests = runRequests(
    row,
    [
      { id: "old", identifier: "Task1", state: "inProgress", attempt: 1, task: { name: "ManualValidation" } },
      { id: "new", identifier: "Task1", state: "completed", attempt: 2, task: { name: "ManualValidation" } },
      { id: "live", state: "inProgress", task: { name: "ManualValidation" } },
    ],
    ["This pipeline needs permission to access a resource before this run can continue."],
  );
  assert.deepEqual(
    requests.map((r) => r.state),
    ["Intervention Requested", "Permission Requested"],
  );
  assert.equal(requests[1].check, "Resource Authorization (Inferred)");
  assert.equal(requests[0].url, row.url);
});

test("project pipeline inventory retains never-run definitions, pending approvals and build results", async () => {
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("build/definitions"))
        return collection([
          { id: 2, name: "CI" },
          { id: 3, name: "New Pipeline" },
        ]);
      if (url.pathname.endsWith("build/builds"))
        return collection(
          url.searchParams.get("statusFilter") === "completed"
            ? [{ id: 42, definition: { id: 2, name: "CI" }, status: "completed", result: "failed" }]
            : [],
        );
      if (url.pathname.endsWith("pipelines/approvals"))
        return collection([
          { id: guid, status: "pending" },
          { id: group1, status: "approved" },
        ]);
      return json({}, 403);
    }),
  );
  const result = await pipelines(api, now, false);
  assert.equal(result.approvals, "available");
  assert.equal(result.release, "unavailable");
  assert.equal(result.environments, "unavailable");
  assert.equal(result.rows.find((r) => r.key === "definition:3")?.state, "Not Run");
  assert.equal(result.rows.find((r) => r.key === "definition:2")?.state, "Failed");
  assert.equal(result.rows.filter((r) => r.event === "approval").length, 1);
});

test("a live run's nested timeline can surface an actionable request", async () => {
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("build/definitions")) return collection([{ id: 5, name: "CI" }]);
      if (url.pathname.endsWith("build/builds")) {
        const live = { id: 42, definition: { id: 5, name: "CI" }, status: "inProgress" };
        return collection(url.searchParams.get("statusFilter") === "completed" ? [] : [live]);
      }
      if (url.pathname.endsWith("/timeline"))
        return json({ records: [{ id: "job", details: { id: "child" }, state: "inProgress" }] });
      if (url.pathname.endsWith("/timeline/child"))
        return json({ records: [{ id: "validation", task: { name: "ManualValidation" }, state: "inProgress" }] });
      return collection();
    }),
  );
  const data = await pipelines(api, now, false);
  assert.equal(data.rows.find((row) => row.check === "Manual Validation")?.state, "Intervention Requested");
});

test("classic release access is probed, read-only, and detects pending approvals and interventions", async () => {
  const options = [{ id: 1, name: "Production" }];
  const api = client(
    transport((url) => {
      assert.equal(url.hostname, "vsrm.dev.azure.com");
      if (url.pathname.endsWith("definitions")) return collection(options);
      if (url.pathname.endsWith("releases"))
        return collection([
          {
            id: 2,
            name: "Release 2",
            status: "active",
            releaseDefinition: options[0],
            environments: [{ id: 3, name: "Prod", status: "inProgress" }],
          },
        ]);
      if (url.pathname.endsWith("approvals"))
        return collection([{ id: 4, status: "pending", release: { id: 2, name: "Release 2" } }]);
      return collection([{ id: 5, status: "pending", name: "Confirm migration" }]);
    }),
  );
  const data = await classicReleases(api, now, false);
  assert.equal(data.available, true);
  assert.ok(data.rows.some((r) => r.state === "Intervention Requested"));
  assert.ok(data.rows.some((r) => r.state === "Approval Requested"));
  let probes = 0;
  const denied = client(transport(() => (probes++, json({}, 403))));
  assert.deepEqual(await classicReleases(denied, now, false), { available: false, rows: [] });
  assert.deepEqual(await classicReleases(denied, now, true), { available: false, rows: [] });
  assert.equal(probes, 1);
});
