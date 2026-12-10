import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../src/azure/http.ts";
import {
  groupReviewsByRepository,
  matchesReviewVisibility,
  matchReviews,
  pullRequest,
  reviews,
} from "../src/azure/reviews.ts";
import { repositoryInventory } from "../src/azure/repositories.ts";
import { configure } from "../src/config.ts";
import { prefs, guid, group1, group2, json, collection, transport, server, client, viewer } from "./helpers/azure.ts";

const candidate = {
  pullRequestId: 31,
  repository: { id: group1, name: "Relay" },
  creationDate: "2026-12-07T11:00:00Z",
  title: "Example",
  status: "active",
};

test("PR approval badges include every individual reviewer but not group aggregate votes", () => {
  const parsed = pullRequest.parse({
    ...candidate,
    reviewers: [
      { id: guid, vote: 0 },
      { id: "another-reviewer", vote: 10 },
      { id: "suggesting-reviewer", vote: 5 },
      { id: "third-reviewer", vote: 10 },
      { id: group2, vote: 10, isContainer: true },
      { id: "rejected-reviewer", vote: -10 },
      { id: "waiting-reviewer", vote: -5 },
      { id: "unvoted-reviewer" },
    ],
  });
  const [pr] = matchReviews([parsed, parsed], viewer, configure(prefs).projectRoot);
  assert.deepEqual(pr.approvalVotes, [10, 5, 10]);
  assert.equal(pr.assignments.length, 2);
  assert.equal(matchesReviewVisibility(pr, { includeApproved: false }), true);
});

test("personal approvals default to shown and drafts stay hidden, with independent controls", () => {
  const reviews = matchReviews(
    [
      { ...candidate, reviewers: [{ id: guid }] },
      { ...candidate, pullRequestId: 32, isDraft: true, reviewers: [{ id: guid }] },
      { ...candidate, pullRequestId: 33, reviewers: [{ id: guid, vote: 5 }] },
      { ...candidate, pullRequestId: 34, isDraft: true, reviewers: [{ id: guid, vote: 10 }] },
      { ...candidate, pullRequestId: 35, reviewers: [{ id: group2, vote: 10 }] },
    ],
    viewer,
    configure(prefs).projectRoot,
  );
  const ids = (visibility?: Parameters<typeof matchesReviewVisibility>[1]) =>
    reviews.filter((pr) => matchesReviewVisibility(pr, visibility)).map((pr) => Number(pr.key.split(":")[1]));
  assert.deepEqual(ids(), [31, 33, 35]);
  assert.deepEqual(ids({ includeDrafts: true }), [31, 32, 33, 34, 35]);
  assert.deepEqual(ids({ includeApproved: false }), [31, 35]);
  assert.deepEqual(ids({ includeDrafts: true, includeApproved: false }), [31, 32, 35]);
  assert.deepEqual(ids({ includeApproved: true }), [31, 33, 35]);
  assert.deepEqual(ids({ includeDrafts: true, includeApproved: true }), [31, 32, 33, 34, 35]);
});

test("hiding failed required checks is opt-in and only hides confirmed failures", () => {
  const [review] = matchReviews([{ ...candidate, reviewers: [{ id: guid }] }], viewer, configure(prefs).projectRoot);
  const failed = { ...review, requiredChecks: "failed" as const };
  assert.equal(matchesReviewVisibility(failed), true);
  assert.equal(matchesReviewVisibility(failed, { hideFailedChecks: false }), true);
  assert.equal(matchesReviewVisibility(failed, { hideFailedChecks: true }), false);
  for (const requiredChecks of ["no-failures", "unavailable", undefined] as const) {
    assert.equal(matchesReviewVisibility({ ...review, requiredChecks }, { hideFailedChecks: true }), true);
  }
  const approved = { ...failed, assignments: review.assignments.map((assignment) => ({ ...assignment, vote: 10 })) };
  assert.equal(matchesReviewVisibility(approved, { includeApproved: true }), true);
  assert.equal(matchesReviewVisibility(approved, { includeApproved: true, hideFailedChecks: true }), false);
});

test("direct/group required and optional assignments, votes, deduplication, and author-only exclusion", () => {
  const result = matchReviews(
    [
      { ...candidate, reviewers: [{ id: guid, isRequired: true, vote: 0 }] },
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
      ...[5, 10].flatMap((vote) => [
        { ...candidate, pullRequestId: 40 + vote, reviewers: [{ id: guid, vote }] },
        {
          ...candidate,
          pullRequestId: 40 + vote,
          reviewers: [
            { id: guid, vote: 0 },
            { id: group2, vote: 0 },
          ],
        },
      ]),
    ],
    {
      user: { id: guid },
      groups: [{ id: group2, subjectDescriptor: "vssgp.Group", displayName: "Core Reviewers" }],
    },
    configure(prefs).projectRoot,
  );
  assert.equal(result.length, 4);
  assert.equal(result.filter((pr) => matchesReviewVisibility(pr)).length, 4);
  assert.equal(result.filter((pr) => matchesReviewVisibility(pr, { includeApproved: false })).length, 2);
  assert.deepEqual(
    result.slice(2).map((pr) => pr.assignments.map((assignment) => [assignment.kind, assignment.vote])),
    [
      [
        ["direct", 5],
        ["group", 0],
      ],
      [
        ["direct", 10],
        ["group", 0],
      ],
    ],
  );
  assert.deepEqual(
    result[0].assignments.map((a) => [a.kind, a.required, a.vote]),
    [
      ["direct", true, 0],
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

test("group approval is not mistaken for the user's PR vote", () => {
  const result = matchReviews(
    [{ ...candidate, reviewers: [{ id: group2, vote: 10 }] }],
    viewer,
    configure(prefs).projectRoot,
  );
  assert.equal(result.length, 1);
});

test("direct identity wins overlapping group aliases and assignment property shapes stay distinct", () => {
  for (const vote of [-10, -5, 0, 5, 10, undefined]) {
    const [review] = matchReviews(
      [
        {
          ...candidate,
          reviewers: [
            { id: guid, descriptor: "vssgp.Group", displayName: "Not a Group Assignment", vote, isRequired: true },
            { id: group2, vote },
            { id: "unrelated", vote },
          ],
        },
      ],
      { user: { id: guid }, groups: [{ id: group2, subjectDescriptor: "vssgp.Group" }] },
      configure(prefs).projectRoot,
    );
    assert.deepEqual(review.assignments, [
      { key: guid, kind: "direct", required: true, vote: vote ?? 0 },
      { key: group2, kind: "group", required: false, vote: vote ?? 0, name: undefined },
    ]);
  }
  for (const displayName of [undefined, "", "Reviewer Name"]) {
    const [review] = matchReviews(
      [{ ...candidate, reviewers: [{ id: group2, displayName }] }],
      { user: { id: guid }, groups: [{ id: group2, providerDisplayName: "Provider Name" }] },
      configure(prefs).projectRoot,
    );
    assert.equal(review.assignments[0].name, displayName ?? "Provider Name");
  }
});

test("PR groups use repository IDs and preserve review order within each repository", () => {
  const items = matchReviews(
    [
      { ...candidate, repository: { id: group1, name: "Zulu" }, reviewers: [{ id: guid }] },
      { ...candidate, pullRequestId: 32, repository: { id: group2, name: "Atlas" }, reviewers: [{ id: guid }] },
      {
        ...candidate,
        pullRequestId: 33,
        repository: { id: group1.toUpperCase(), name: "Zulu" },
        creationDate: "2026-12-07T11:30:00Z",
        reviewers: [{ id: guid }],
      },
    ],
    viewer,
    configure(prefs).projectRoot,
  );
  assert.deepEqual(
    groupReviewsByRepository(items).map((group) => [group.name, group.reviews.map((pr) => pr.key)]),
    [
      ["Atlas", [`${group2}:32`]],
      ["Zulu", [`${group1}:33`, `${group1}:31`]],
    ],
  );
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

test("favorites reorder repository groups without pinning empty repos, merging names, or reordering PRs", () => {
  const [pr] = matchReviews([{ ...candidate, reviewers: [{ id: guid }] }], viewer, configure(prefs).projectRoot);
  const items = [
    { ...pr, key: "a:1", repositoryId: "a", repository: "Alpha" },
    { ...pr, key: "z:1", repositoryId: "z", repository: "Zulu" },
    { ...pr, key: "b:2", repositoryId: "b", repository: "Beta" },
    { ...pr, key: "b:1", repositoryId: "b", repository: "Beta" },
    { ...pr, key: "other:1", repositoryId: "other", repository: "Beta" },
  ];
  const groups = groupReviewsByRepository(items, ["{Z}", "B", "empty"]);
  assert.deepEqual(
    groups.map((repo) => repo.id),
    ["b", "z", "a", "other"],
  );
  assert.deepEqual(
    groups[0].reviews.map((pr) => pr.key),
    ["b:2", "b:1"],
  );
  assert.deepEqual(groupReviewsByRepository([], ["z"]), []);
});

test("repository inventory paginates all configured projects independently of PRs and reports access errors", async () => {
  const requested: string[] = [];
  const api = client(
    transport((url) => {
      assert.ok(url.pathname.endsWith("/git/repositories"));
      requested.push(url.pathname);
      if (url.pathname.includes("/Extra/"))
        return collection([
          { id: group1, name: "Same Name", project: { id: group1, name: "Extra" } },
          { id: group2.toUpperCase(), name: "Empty Repo", project: { id: group1, name: "Extra" } },
        ]);
      if (url.pathname.includes("/Denied/")) return json({}, 403);
      return url.searchParams.has("continuationToken")
        ? collection([{ id: guid, name: "Same Name" }])
        : collection([{ id: group2, name: "Empty Repo" }], { "x-ms-continuationtoken": "next" });
    }),
    { ...prefs, prOnlyProjects: "Extra, Denied" },
  );
  const inventory = await repositoryInventory(api);
  assert.equal(requested.length, 4);
  assert.equal(inventory.repositories.length, 3);
  assert.equal(inventory.repositories.filter((repo) => repo.name === "Same Name").length, 2);
  assert.ok(inventory.repositories.some((repo) => repo.name === "Empty Repo"));
  assert.match(inventory.notes[0], /Denied.*403/u);
  await assert.rejects(
    repositoryInventory(client(transport(() => json({}, 401)))),
    (error: ApiError) => error.status === 401,
  );
});
