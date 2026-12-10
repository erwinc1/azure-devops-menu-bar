import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewBadges, reviewVotes, voteState } from "../src/review-votes.ts";

test("all Azure DevOps review votes have distinct icons and labels", () => {
  const states = [-10, -5, 0, 5, 10].map(voteState);
  assert.deepEqual(
    states.map(({ label }) => label),
    ["Rejected", "Waiting for Author", "No Vote", "Approved With Suggestions", "Approved"],
  );
  assert.equal(new Set(states.map(({ icon }) => icon)).size, states.length);
  assert.deepEqual(voteState(1), voteState(0));
});

test("PRs show non-approval direct or group vote states once in a stable order", () => {
  assert.deepEqual(
    reviewVotes({
      assignments: [
        { key: "first-group", kind: "group", vote: 0, required: true },
        { key: "direct", kind: "direct", vote: 10, required: false },
        { key: "second-group", kind: "group", vote: -5, required: false },
        { key: "third-group", kind: "group", vote: 0, required: false },
      ],
    }),
    [-5, 0, 10].map(voteState),
  );
});

test("every approving reviewer adds a checkmark, including approvals with suggestions", () => {
  const assignments = [{ key: "direct", kind: "direct" as const, vote: 0, required: true }];
  assert.deepEqual(reviewBadges({ assignments, approvalVotes: [10, 5, 10] }), [
    voteState(0),
    voteState(10),
    { icon: "\u2705", label: "Approved With Suggestions" },
    voteState(10),
  ]);
  assert.deepEqual(reviewBadges({ assignments, approvalVotes: [] }), [voteState(0)]);
});

test("cached PRs without complete reviewer votes repeat approval badges from available assignments", () => {
  const assignments = [
    { key: "direct", kind: "direct" as const, vote: 10, required: true },
    { key: "group", kind: "group" as const, vote: 10, required: false },
  ];
  assert.deepEqual(reviewBadges({ assignments }), [voteState(10), voteState(10)]);
});

test("a required check failure appends one warning even on approved PRs", () => {
  const assignments = [{ key: "direct", kind: "direct" as const, vote: 10, required: true }];
  assert.deepEqual(reviewBadges({ assignments, requiredChecks: "failed" }), [
    voteState(10),
    { icon: "\u26A0\uFE0F", label: "Required checks failed" },
  ]);
  for (const requiredChecks of ["no-failures", "unavailable", undefined] as const) {
    assert.deepEqual(reviewBadges({ assignments, requiredChecks }), [voteState(10)]);
  }
});

test("a new PR badge appears alongside votes and checks", () => {
  const pr = {
    assignments: [{ key: "direct", kind: "direct" as const, vote: 0, required: true }],
    requiredChecks: "failed" as const,
  };
  const badges = reviewBadges(pr);
  assert.deepEqual(reviewBadges(pr, true), [{ icon: "\u{1F195}", label: "New pull request" }, ...badges]);
  assert.deepEqual(reviewBadges(pr, false), badges);
});
