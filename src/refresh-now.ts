import {
  environment,
  getPreferenceValues,
  launchCommand,
  type LaunchProps,
  LaunchType,
  PopToRootType,
  showHUD,
} from "@raycast/api";
import type { Prefs } from "./config.ts";
import { demoSnapshot } from "./demo.ts";
import { refresh, type Result } from "./monitor.ts";
import { acknowledgeRefresh, notify } from "./refresh-feedback.ts";

export default async function RefreshNow({ launchContext }: LaunchProps<{ launchContext: { id?: string } }>) {
  acknowledgeRefresh(launchContext?.id);
  if (environment.isDevelopment && demoSnapshot) return;
  let result: Result;
  try {
    result = await refresh(environment.supportPath, getPreferenceValues<Prefs>(), false, { preferenceSource: "view" });
  } catch {
    await showHUD("Could not load Extension Preferences", { popToRootType: PopToRootType.Suspended });
    return;
  }
  if (result.problem) {
    await showHUD(result.problem, { popToRootType: PopToRootType.Suspended });
    return;
  }
  try {
    await launchCommand({ name: "menu-bar", type: LaunchType.Background });
  } catch {
    await showHUD("Refreshed. Reopen the Azure DevOps menu.", { popToRootType: PopToRootType.Suspended });
  }
  if (result.events?.length) await notify(result.events);
}
