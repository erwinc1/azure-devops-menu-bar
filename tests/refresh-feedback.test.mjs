import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { load } from "./helpers/ui-harness.mjs";

test("event alerts use a toast in views and HUDs outside views", async () => {
  const calls = [];
  const { notify } = await load("refresh-feedback.ts", {
    "@raycast/api": {
      Toast: { Style: { Success: "success" } },
      showToast: async (options) => calls.push({ kind: "toast", ...options }),
      showHUD: async (title) => calls.push({ kind: "hud", title }),
    },
  });
  const events = [{ kind: "direct" }, { kind: "direct" }, { kind: "approval" }];
  for (const mode of ["view", "menu", "background"]) await notify(events, mode);
  assert.deepEqual(calls, [
    { kind: "toast", style: "success", title: "Azure DevOps", message: "2 direct review, 1 approval" },
    { kind: "hud", title: "Azure DevOps: 2 direct review, 1 approval" },
    { kind: "hud", title: "Azure DevOps: 2 direct review, 1 approval" },
  ]);
});

test("pipeline alerts include every pipeline/run name and actual status in both toasts and HUDs", async () => {
  const calls = [];
  const { notify } = await load("refresh-feedback.ts", {
    "@raycast/api": {
      Toast: { Style: { Success: "success" } },
      showToast: async (options) => calls.push(options.message),
      showHUD: async (title) => calls.push(title),
    },
  });
  const events = [
    { kind: "failed", detail: "Deploy #42 (Partially Succeeded)" },
    { kind: "failed", detail: "Build #7 (Failed)" },
    { kind: "approval", detail: "Release: Release-2 / Production (Approval Requested)" },
    { kind: "direct" },
  ];
  const summary =
    "2 failure: Deploy #42 (Partially Succeeded); Build #7 (Failed), 1 approval: Release: Release-2 / Production (Approval Requested), 1 direct review";
  for (const mode of ["view", "menu", "background"]) await notify(events, mode);
  assert.deepEqual(calls, [summary, `Azure DevOps: ${summary}`, `Azure DevOps: ${summary}`]);
  const privacy = await readFile(new URL("../PRIVACY.md", import.meta.url), "utf8");
  assert.match(privacy, /pipeline alerts also include pipeline\/run names and status, but not links/u);
  assert.doesNotMatch(privacy, /not names or links/u);
});
