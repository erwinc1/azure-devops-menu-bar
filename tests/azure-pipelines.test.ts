import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classify,
  matchesPipelineVisibility,
  pipelineMenuRows,
  stateEvent,
  type PipelineRow,
  type State,
} from "../src/pipeline-state.ts";
import { runRequests } from "../src/azure/builds.ts";
import { pipelines } from "../src/azure/pipelines.ts";
import { classicReleases } from "../src/azure/releases.ts";
import { configure } from "../src/config.ts";
import { prefs, guid, group1, group2, now, json, collection, transport, client, viewer } from "./helpers/azure.ts";

test("build and deployment status classification does not confuse partial, canceling, and canceled", () => {
  assert.equal(classify("inProgress"), "Running");
  assert.equal(classify("cancelling", "none"), "Cancellation Requested");
  assert.equal(classify("completed", "canceled"), "Canceled");
  assert.equal(classify("completed", "failed"), "Failed");
  assert.equal(classify("completed", "succeeded"), "Succeeded");
  assert.equal(classify("completed", "partiallySucceeded"), "Partially Succeeded");
  assert.equal(classify("postponed"), "Queued");
});

test("state aliases preserve result precedence, case handling, and unknown-value fallbacks", () => {
  const statuses: [string, State][] = [
    ["cancelling", "Cancellation Requested"],
    ["canceling", "Cancellation Requested"],
    ["notstarted", "Queued"],
    ["postponed", "Queued"],
    ["queued", "Queued"],
    ["scheduled", "Queued"],
    ["inprogress", "Running"],
    ["running", "Running"],
    ["deploying", "Running"],
    ["succeeded", "Succeeded"],
    ["partiallysucceeded", "Partially Succeeded"],
    ["failed", "Failed"],
    ["rejected", "Failed"],
    ["cancelled", "Canceled"],
    ["canceled", "Canceled"],
    ["abandoned", "Canceled"],
    ["undefined", "Not Run"],
    ["notdeployed", "Not Run"],
  ];
  const results: [string, State][] = [
    ["succeeded", "Succeeded"],
    ["succeededwithissues", "Partially Succeeded"],
    ["partiallysucceeded", "Partially Succeeded"],
    ["failed", "Failed"],
    ["cancelled", "Canceled"],
    ["canceled", "Canceled"],
    ["abandoned", "Canceled"],
  ];
  for (const [status, expected] of statuses) {
    assert.equal(classify(status), expected);
    assert.equal(classify(status.toUpperCase(), "unknown"), expected);
    for (const [result, expectedResult] of results) {
      assert.equal(classify(status, result.toUpperCase()), expectedResult);
    }
  }
  for (const value of [undefined, "", "none", "completed", "constructor", "__proto__", "toString"]) {
    assert.equal(classify(value), "Unknown");
    assert.equal(classify(value, value), "Unknown");
    assert.equal(classify("running", value), "Running");
    assert.equal(classify(value, "failed"), "Failed");
  }
  assert.equal(classify("succeededwithissues"), "Unknown");
  assert.equal(classify("running", "rejected"), "Running");
});

test("every pipeline state retains its notification event or explicit absence", () => {
  const cases: [State, ReturnType<typeof stateEvent>][] = [
    ["Approval Requested", "approval"],
    ["Permission Requested", "permission"],
    ["Intervention Requested", "intervention"],
    ["Cancellation Requested", "cancellation"],
    ["Partially Succeeded", "failed"],
    ["Failed", "failed"],
    ["Succeeded", "succeeded"],
    ["Canceled", "canceled"],
    ["Queued", undefined],
    ["Running", undefined],
    ["Not Run", undefined],
    ["Unknown", undefined],
  ];
  for (const [state, expected] of cases) assert.equal(stateEvent(state), expected);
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
  const { rows: requests } = runRequests(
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

test("project pipeline inventory retains paginated definitions, pending approvals and build results", async () => {
  const definitionOrders: (string | null)[] = [];
  const approvalId = (index: number) => `2fefc2ed-4718-4446-9e98-${String(index).padStart(12, "0")}`;
  const checkpoint = (index: number, state = "inProgress") => ({
    id: approvalId(index),
    type: "Checkpoint.Approval",
    state,
  });
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("build/definitions")) {
        const order = url.searchParams.get("queryOrder");
        definitionOrders.push(order);
        if (!url.searchParams.has("continuationToken"))
          return collection([{ id: 2, name: "CI" }], { "x-ms-continuationtoken": "2026-12-07T12:00:00Z" });
        if (!order)
          return json(
            {
              typeKey: "InvalidDefinitionQueryException",
              message: "Continuation token timestamp without query order is ambiguous.",
            },
            400,
          );
        return collection([{ id: 3, name: "New Pipeline" }]);
      }
      if (url.pathname.endsWith("build/builds"))
        return collection(
          url.searchParams.get("statusFilter") === "completed"
            ? [{ id: 42, definition: { id: 2, name: "CI" }, status: "completed", result: "failed" }]
            : [
                { id: 90, definition: { id: 5, name: "Deploy" }, status: "inProgress" },
                { id: 91, definition: { id: 6, name: "Verify" }, status: "inProgress" },
              ],
        );
      if (url.pathname.endsWith("/90/timeline"))
        return json({
          records: [
            checkpoint(1),
            checkpoint(3),
            checkpoint(4),
            checkpoint(5),
            checkpoint(9),
            checkpoint(10, "completed"),
          ],
        });
      if (url.pathname.endsWith("/91/timeline"))
        return json({ records: [checkpoint(2), checkpoint(6), checkpoint(7), checkpoint(8)] });
      if (url.pathname.endsWith("pipelines/approvals")) {
        assert.deepEqual(
          url.searchParams.get("approvalIds")?.split(",").sort(),
          Array.from({ length: 10 }, (_, index) => approvalId(index + 1)).sort(),
        );
        assert.equal(url.searchParams.get("$expand"), "steps");
        const direct = { status: "pending", assignedApprover: { id: guid } };
        const group = { status: "pending", assignedApprover: { descriptor: "vssgp.Group" } };
        return collection([
          { id: approvalId(1).toUpperCase(), status: "pending", steps: [direct] },
          { id: approvalId(2), status: "pending", steps: [group] },
          { id: approvalId(3), status: "pending", blockedApprovers: [{ id: guid }], steps: [group] },
          { id: approvalId(4), status: "pending", steps: [{ ...direct, assignedApprover: { id: group1 } }] },
          {
            id: approvalId(5),
            status: "pending",
            steps: [group, { status: "approved", actualApprover: { id: guid } }],
          },
          {
            id: approvalId(6),
            status: "pending",
            steps: [group, { status: "approved", actualApprover: { id: group1 } }],
          },
          { id: approvalId(7), status: "pending", steps: [{ ...direct, status: "uninitiated" }] },
          { id: approvalId(8), status: "approved", steps: [group] },
          { id: approvalId(9), status: "pending" },
          { id: approvalId(10), status: "pending", steps: [direct] },
        ]);
      }
      return json({}, 403);
    }),
  );
  const result = await pipelines(api, now, false, viewer);
  assert.deepEqual(definitionOrders, ["lastModifiedDescending", "lastModifiedDescending"]);
  assert.equal(result.approvals, "available");
  assert.equal(result.release, "unavailable");
  assert.equal(result.environments, "unavailable");
  assert.equal(result.rows.find((r) => r.key === "definition:3")?.state, "Not Run");
  assert.equal(result.rows.find((r) => r.key === "definition:2")?.state, "Failed");
  assert.equal(result.rows.find((r) => r.key === "build:90")?.approvedByMe, true);
  assert.equal(result.rows.find((r) => r.key === "build:91")?.approvedByMe, false);
  assert.deepEqual(
    result.rows
      .filter((r) => r.event === "approval")
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((r) => [r.key, r.title, r.url]),
    [
      [
        `approval:${approvalId(1)}`,
        "Deploy #90",
        `${configure(prefs).projectRoot}/_build/results?buildId=90&view=results`,
      ],
      [
        `approval:${approvalId(2)}`,
        "Verify #91",
        `${configure(prefs).projectRoot}/_build/results?buildId=91&view=results`,
      ],
      [
        `approval:${approvalId(6)}`,
        "Verify #91",
        `${configure(prefs).projectRoot}/_build/results?buildId=91&view=results`,
      ],
    ],
  );
  assert.ok(result.notes.some((note) => note.includes("could not be verified")));
});

test("a live run's nested timeline can surface an actionable request with null identifiers", async () => {
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("build/definitions")) return collection([{ id: 5, name: "CI" }]);
      if (url.pathname.endsWith("build/builds")) {
        const live = { id: 42, definition: { id: 5, name: "CI" }, status: "inProgress" };
        return collection(url.searchParams.get("statusFilter") === "completed" ? [] : [live]);
      }
      if (url.pathname.endsWith("/timeline"))
        return json({ records: [{ id: "job", identifier: null, details: { id: "child" }, state: "inProgress" }] });
      if (url.pathname.endsWith("/timeline/child"))
        return json({
          records: [{ id: "validation", identifier: null, refName: "ManualValidation", state: "inProgress" }],
        });
      return collection();
    }),
  );
  const data = await pipelines(api, now, false, viewer);
  const request = data.rows.find((row) => row.check === "Manual Validation");
  assert.equal(request?.state, "Intervention Requested");
  assert.equal(request.key, "build:42:validation:validation:1");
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
      if (url.pathname.endsWith("approvals")) {
        if (url.searchParams.get("includeMyGroupApprovals") !== "false")
          return json(
            { typeKey: "InvalidRequestException", message: "VS4029130: Invalid parameter combination." },
            400,
          );
        assert.equal(url.searchParams.has("assignedToFilter"), false);
        const stageApproval = {
          release: { id: 2, name: "Release 2" },
          releaseEnvironment: { id: 3, name: "Prod" },
          approvalType: "preDeploy",
          attempt: 1,
        };
        if (url.searchParams.get("statusFilter") === "approved") {
          assert.equal(url.searchParams.get("releaseIdsFilter"), "2");
          return collection([{ ...stageApproval, id: 4, status: "approved", approvedBy: { id: guid } }]);
        }
        assert.equal(url.searchParams.get("statusFilter"), "pending");
        assert.equal(url.searchParams.has("releaseIdsFilter"), false);
        return collection([
          { ...stageApproval, id: 5, status: "pending", approver: { id: group2 } },
          { ...stageApproval, id: 6, attempt: 2, status: "pending", approver: { id: group2 } },
          { ...stageApproval, id: 7, approvalType: "postDeploy", status: "pending", approver: { id: guid } },
          { ...stageApproval, id: 8, attempt: 2, status: "pending", approver: { id: group1 } },
        ]);
      }
      return collection([{ id: 5, status: "pending", name: "Confirm migration" }]);
    }),
  );
  const data = await classicReleases(api, now, false, viewer);
  assert.equal(data.available, true);
  assert.ok(data.rows.some((r) => r.state === "Intervention Requested"));
  assert.deepEqual(
    data.rows.filter((r) => r.state === "Approval Requested").map((r) => r.key),
    ["classic-approval:6", "classic-approval:7"],
  );
  let probes = 0;
  const denied = client(transport(() => (probes++, json({}, 403))));
  assert.deepEqual(await classicReleases(denied, now, false, viewer), { available: false, rows: [] });
  assert.deepEqual(await classicReleases(denied, now, true, viewer), { available: false, rows: [] });
  assert.equal(probes, 1);
});

test("pipeline menu keeps attention first, correlates by run identity, and excludes passive items from attention", () => {
  const run: PipelineRow = {
    key: "build:1",
    runKey: "build:1",
    pipelineId: "build:5",
    pipeline: "Deploy",
    title: "Deploy #1",
    kind: "Run",
    state: "Running",
    url: "https://example.test",
  };
  const rows: PipelineRow[] = [
    { ...run, key: "env:1:1", kind: "Environment Deployment" },
    run,
    { ...run, key: "definition:5", kind: "Pipeline" },
    { ...run, key: "done", runKey: "done", state: "Succeeded", approvedByMe: true },
    { ...run, key: "approved-env", runKey: "build:2", kind: "Environment Deployment" },
    { ...run, key: "build:2", runKey: "build:2", approvedByMe: true },
    { ...run, key: "build:3", runKey: "build:3", state: "Queued" },
    { ...run, key: "request", kind: "Request", state: "Approval Requested", approvedByMe: true },
    { ...run, key: "canceling", runKey: "build:4", state: "Cancellation Requested" },
  ];
  assert.deepEqual(
    pipelineMenuRows(rows).map((row) => row.key),
    ["request", "canceling", "build:2", "build:3"],
  );
  assert.deepEqual(
    pipelineMenuRows(rows, false).map((row) => row.key),
    ["request", "canceling", "build:3"],
  );
  assert.deepEqual(
    pipelineMenuRows(rows.filter((row) => row.key !== "request")).map((row) => row.key),
    ["canceling", "build:1", "build:2", "build:3"],
  );
  assert.equal(
    matchesPipelineVisibility(
      rows.find((row) => row.key === "request")!,
      false,
    ),
    true,
  );
  assert.equal(
    matchesPipelineVisibility(
      rows.find((row) => row.key === "build:2")!,
      false,
    ),
    false,
  );
});

test("YAML personal checkmarks follow each pending gate and clear when execution resumes", async () => {
  const approvalId = (gate: number) => `3fefc2ed-4718-4446-9e98-00000000000${gate}`;
  for (const phase of [
    { gate: 1, personal: false, waiting: true },
    { gate: 1, personal: true, waiting: true },
    { gate: 1, personal: true, waiting: false },
    { gate: 2, personal: false, waiting: true },
    { gate: 2, personal: true, waiting: true },
    { gate: 2, personal: true, waiting: false },
  ]) {
    const api = client(
      transport((url) => {
        if (url.pathname.endsWith("build/definitions")) return collection();
        if (url.pathname.endsWith("build/builds"))
          return collection(
            url.searchParams.get("statusFilter") === "completed"
              ? []
              : [{ id: 10, definition: { id: 1, name: "Deploy" }, status: "inProgress" }],
          );
        if (url.pathname.endsWith("/timeline"))
          return json({
            records: Array.from({ length: phase.gate }, (_, index) => ({
              id: approvalId(index + 1),
              type: "Checkpoint.Approval",
              state: index + 1 === phase.gate && phase.waiting ? "inProgress" : "completed",
            })),
          });
        if (url.pathname.endsWith("pipelines/approvals"))
          return collection(
            Array.from({ length: phase.gate }, (_, index) => {
              const current = index + 1 === phase.gate;
              const personal = !current || phase.personal;
              return {
                id: approvalId(index + 1),
                status: current && phase.waiting ? "pending" : "approved",
                steps: [
                  {
                    status: personal ? "approved" : "pending",
                    assignedApprover: { id: guid },
                    actualApprover: personal ? { id: guid } : undefined,
                  },
                  { status: "pending", assignedApprover: { id: group1 } },
                ],
              };
            }),
          );
        return json({}, 403);
      }),
    );
    const data = await pipelines(api, now, true, viewer);
    const approved = phase.waiting && phase.personal;
    assert.equal(data.rows.find((row) => row.key === "build:10")?.approvedByMe, approved, JSON.stringify(phase));
    assert.equal(
      data.rows.some((row) => row.state === "Approval Requested"),
      phase.waiting && !phase.personal,
    );
    assert.equal(pipelineMenuRows(data.rows, false).length, approved ? 0 : 1);
    assert.equal(
      matchesPipelineVisibility(
        data.rows.find((row) => row.key === "build:10")!,
        false,
      ),
      !approved,
    );
  }
});

test("completed nested YAML checkpoints do not retain personal approval during resumed execution", async () => {
  const approvalId = "3fefc2ed-4718-4446-9e98-000000000001";
  const queried: string[] = [];
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("build/definitions")) return collection();
      if (url.pathname.endsWith("build/builds")) {
        const completed = url.searchParams.get("statusFilter") === "completed";
        return collection([
          {
            id: completed ? 9 : 10,
            definition: { id: 1, name: "Deploy" },
            status: completed ? "completed" : "inProgress",
            result: completed ? "succeeded" : undefined,
          },
        ]);
      }
      if (url.pathname.endsWith("/timeline"))
        return json({
          records: [
            { id: "old", identifier: "stage", attempt: 1, state: "completed", details: { id: "retired" } },
            { id: "new", identifier: "stage", attempt: 2, state: "completed", details: { id: "nested" } },
          ],
        });
      if (url.pathname.endsWith("/timeline/nested"))
        return json({
          records: [
            { id: approvalId, type: "Checkpoint.Approval", state: "completed" },
            {
              id: "stale-task",
              state: "inProgress",
              task: { name: "ManualValidation" },
              issues: [{ message: "This pipeline needs permission to access a resource." }],
            },
          ],
        });
      assert.ok(!url.pathname.endsWith("/retired"));
      if (url.pathname.endsWith("pipelines/approvals")) {
        queried.push(...(url.searchParams.get("approvalIds")?.split(",") ?? []));
        return collection([
          { id: approvalId, status: "approved", steps: [{ status: "approved", actualApprover: { id: guid } }] },
        ]);
      }
      return json({}, 403);
    }),
  );
  const data = await pipelines(api, now, true, viewer);
  assert.deepEqual(queried, [approvalId]);
  assert.equal(data.rows.find((row) => row.key === "build:10")?.approvedByMe, false);
  assert.equal(data.rows.find((row) => row.key === "build:9")?.approvedByMe, false);
  assert.deepEqual(
    pipelineMenuRows(data.rows).map((row) => row.key),
    ["build:10"],
  );
  assert.deepEqual(
    pipelineMenuRows(data.rows, false).map((row) => row.key),
    ["build:10"],
  );
  assert.equal(
    data.rows.some((row) => row.kind === "Request"),
    false,
  );
  assert.equal(
    data.rows.some((row) => row.event === "approval"),
    false,
  );
});

test("classic personal checkmarks distinguish pre/post gates and clear after each resumes", async () => {
  for (const phase of [
    { type: "preDeploy", personal: false, waiting: true },
    { type: "preDeploy", personal: true, waiting: true },
    { type: "preDeploy", personal: true, waiting: false },
    { type: "postDeploy", personal: false, waiting: true },
    { type: "postDeploy", personal: true, waiting: true },
    { type: "postDeploy", personal: true, waiting: false },
  ]) {
    const api = client(
      transport((url) => {
        if (url.pathname.endsWith("definitions")) return collection();
        if (url.pathname.endsWith("releases"))
          return collection([
            {
              id: 2,
              name: "Release 2",
              status: "active",
              releaseDefinition: { id: 1, name: "Deploy" },
              environments: [{ id: 3, name: "Prod", status: "inProgress", deploySteps: [{ attempt: 1 }] }],
            },
          ]);
        if (url.pathname.endsWith("approvals")) {
          const approval = (id: number, approvalType: string, personal: boolean) => ({
            id,
            release: { id: 2 },
            releaseEnvironment: { id: 3 },
            status: personal ? "approved" : "pending",
            approvedBy: personal ? { id: guid } : undefined,
            approver: { id: guid },
            approvalType,
            attempt: 1,
          });
          if (url.searchParams.get("statusFilter") === "pending")
            return collection(
              phase.waiting
                ? [{ ...approval(11, phase.type, false), approver: { id: phase.personal ? group1 : guid } }]
                : [],
            );
          return collection([
            ...(phase.type === "postDeploy" ? [approval(9, "preDeploy", true)] : []),
            ...(phase.personal ? [approval(10, phase.type, true)] : []),
          ]);
        }
        return collection();
      }),
    );
    const data = await classicReleases(api, now, false, viewer);
    const approved = phase.waiting && phase.personal;
    assert.equal(
      Boolean(data.rows.find((row) => row.key === "release:2:stage:3:1")?.approvedByMe),
      approved,
      JSON.stringify(phase),
    );
    assert.equal(
      data.rows.some((row) => row.state === "Approval Requested"),
      phase.waiting && !phase.personal,
    );
    assert.equal(pipelineMenuRows(data.rows, false).length, approved ? 0 : 1);
  }
});

test("classic resumed stages clear personal approval and do not attribute stale attempts", async () => {
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("definitions")) return collection([{ id: 1, name: "Deploy" }]);
      if (url.pathname.endsWith("releases")) {
        if (url.searchParams.has("environmentStatusFilter"))
          assert.equal(url.searchParams.get("environmentStatusFilter"), "98");
        return collection([
          {
            id: 2,
            name: "Release 2",
            status: "active",
            releaseDefinition: { id: 1, name: "Deploy" },
            environments: [
              { id: 3, name: "Prod", status: "inProgress", deploySteps: [{ attempt: 2 }] },
              { id: 4, name: "Queued", status: "queued", deploySteps: [{ attempt: 1 }] },
              { id: 5, name: "Done", status: "succeeded", deploySteps: [{ attempt: 1 }] },
              { id: 6, name: "Future", status: "notStarted" },
            ],
          },
        ]);
      }
      if (url.pathname.endsWith("approvals"))
        return collection(
          url.searchParams.get("statusFilter") === "pending"
            ? []
            : [
                {
                  id: 10,
                  release: { id: 2 },
                  releaseEnvironment: { id: 3 },
                  status: "approved",
                  approvedBy: { id: guid },
                  approvalType: "preDeploy",
                  attempt: 2,
                },
                {
                  id: 11,
                  release: { id: 2 },
                  releaseEnvironment: { id: 4 },
                  status: "approved",
                  approvedBy: { id: guid },
                  approvalType: "preDeploy",
                  attempt: 0,
                },
                {
                  id: 12,
                  release: { id: 2 },
                  releaseEnvironment: { id: 5 },
                  status: "approved",
                  approvedBy: { id: guid },
                  approvalType: "preDeploy",
                  attempt: 1,
                },
              ],
        );
      return collection();
    }),
  );
  const data = await classicReleases(api, now, false, viewer);
  assert.equal(data.available, true);
  assert.equal(data.rows.find((row) => row.key === "release:2:stage:3:2")?.approvedByMe, false);
  assert.equal(data.rows.find((row) => row.key === "release:2:stage:4:1")?.approvedByMe, false);
  assert.equal(data.rows.find((row) => row.key === "release:2:stage:5:1")?.approvedByMe, false);
  assert.deepEqual(
    pipelineMenuRows(data.rows).map((row) => row.key),
    ["release:2:stage:3:2", "release:2:stage:4:1"],
  );
  assert.deepEqual(
    pipelineMenuRows(data.rows, false).map((row) => row.key),
    ["release:2:stage:3:2", "release:2:stage:4:1"],
  );
});

test("classic manual intervention replaces only its paused stage in pipeline activity", async () => {
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("definitions")) return collection([{ id: 1, name: "Deploy" }]);
      if (url.pathname.endsWith("releases"))
        return collection([
          {
            id: 2,
            name: "Release 2",
            status: "active",
            releaseDefinition: { id: 1, name: "Deploy" },
            environments: [
              { id: 3, name: "Prod", status: "inProgress", deploySteps: [{ attempt: 1 }, { attempt: 2 }] },
              { id: 4, name: "Staging", status: "inProgress" },
            ],
          },
        ]);
      if (url.pathname.endsWith("manualinterventions"))
        return collection([
          { id: 10, status: "pending", name: "Review Prod", releaseEnvironment: { id: 3 } },
          { id: 11, status: "pending", name: "Review Unknown Stage" },
          { id: 12, status: "approved", name: "Review Staging", releaseEnvironment: { id: 4 } },
        ]);
      return collection();
    }),
  );
  const { rows } = await classicReleases(api, now, false, viewer);
  assert.ok(rows.some((row) => row.key === "release:2:stage:3:2"));
  assert.deepEqual(
    pipelineMenuRows(rows).map((row) => row.key),
    ["classic-intervention:2:10", "classic-intervention:2:11", "release:2:stage:4:1"],
  );
});

test("classic releases awaiting other approvers appear after personal approval, even with no eligible pending request", async () => {
  const item = {
    id: 2,
    name: "Release 2",
    status: "active",
    releaseDefinition: { id: 1, name: "Deploy" },
    environments: [{ id: 3, name: "Prod", status: "notStarted", deploySteps: [{ attempt: 1 }] }],
  };
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("definitions")) return collection([{ id: 1, name: "Deploy" }]);
      if (url.pathname.endsWith("releases")) return collection();
      if (url.pathname.endsWith("/releases/2")) return json(item);
      if (url.pathname.endsWith("approvals")) {
        const approved = url.searchParams.get("statusFilter") === "approved";
        return collection([
          {
            id: approved ? 10 : 11,
            release: { id: 2 },
            releaseEnvironment: { id: 3 },
            status: approved ? "approved" : "pending",
            approvedBy: approved ? { id: guid } : undefined,
            approver: { id: group1 },
            approvalType: "preDeploy",
            attempt: 1,
          },
        ]);
      }
      return collection();
    }),
  );
  const data = await classicReleases(api, now, false, viewer);
  const visible = pipelineMenuRows(data.rows);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].approvedByMe, true);
  assert.equal(visible[0].state, "Queued");
  assert.equal(visible[0].event, undefined);
  assert.deepEqual(pipelineMenuRows(data.rows, false), []);
});

test("classic activity remains visible with an explicit note when optional approval details are unavailable", async () => {
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("definitions")) return collection([{ id: 1, name: "Deploy" }]);
      if (url.pathname.endsWith("releases"))
        return collection([
          {
            id: 2,
            name: "Release 2",
            status: "active",
            releaseDefinition: { id: 1, name: "Deploy" },
            environments: [{ id: 3, name: "Prod", status: "inProgress" }],
          },
        ]);
      if (url.pathname.endsWith("approvals")) return json({}, 403);
      return collection();
    }),
  );
  const data = await classicReleases(api, now, false, viewer);
  assert.equal(pipelineMenuRows(data.rows).length, 1);
  assert.ok(data.notes?.some((note) => note.includes("approval details could not be read")));
  assert.equal(
    data.rows.some((row) => row.approvedByMe),
    false,
  );
});
