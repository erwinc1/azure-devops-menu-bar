import { Cache, launchCommand, LaunchType, PopToRootType, showHUD } from "@raycast/api";
import { randomUUID } from "node:crypto";
import type { EventKind } from "./config.ts";
import type { Result } from "./monitor.ts";

const launchCache = { namespace: "manual-refresh" };

export function acknowledgeRefresh(id?: string) {
  if (id) new Cache(launchCache).set("started", id);
}

const eventNames: Record<EventKind, string> = {
  direct: "direct review",
  group: "group review",
  approval: "approval",
  permission: "authorization",
  intervention: "intervention",
  cancellation: "cancellation request",
  failed: "failure",
  succeeded: "success",
  canceled: "canceled run",
};

export async function notify(events: NonNullable<Result["events"]>) {
  const counts = new Map<EventKind, number>();
  for (const event of events) counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
  const summary = [...counts].map(([kind, count]) => `${count} ${eventNames[kind]}`).join(", ");
  await showHUD(`Azure DevOps: ${summary}`);
}

export async function launchRefresh() {
  const id = randomUUID();
  try {
    await launchCommand({ name: "refresh-now", type: LaunchType.UserInitiated, context: { id } });
  } catch {
    // Reopen the disk-backed cache: another command may have written the acknowledgement.
    if (new Cache(launchCache).get("started") === id) return;
    await showHUD("Could not start Azure DevOps refresh", { popToRootType: PopToRootType.Suspended });
  }
}
