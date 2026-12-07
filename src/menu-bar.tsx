import {
  environment,
  Icon,
  launchCommand,
  LaunchType,
  MenuBarExtra,
  open,
  openExtensionPreferences,
} from "@raycast/api";
import { actionStates } from "./azure/pipelines.ts";
import { reviewLabel, statusIcon, useMonitor } from "./ui.tsx";

export default function MenuBar() {
  const { snapshot, loading, problem, run } = useMonitor(environment.launchType === LaunchType.Background);
  const requests = snapshot?.rows.filter((row) => actionStates.has(row.state) && row.kind !== "Pipeline") ?? [];
  const reviewCount = snapshot?.reviews.length ?? 0;
  const pipelineSummary = snapshot?.rows.filter((row) => row.kind === "Pipeline" && row.state !== "Not Run") ?? [];
  const failures = pipelineSummary.filter((row) => ["Failed", "Partially Succeeded"].includes(row.state)).length;
  const badge = snapshot ? `ADO ${reviewCount}·${requests.length}·${failures}` : "ADO";
  return (
    <MenuBarExtra
      icon={Icon.Code}
      title={badge}
      isLoading={loading}
      tooltip="Azure DevOps: reviews · actionable requests · latest failed pipelines"
    >
      <MenuBarExtra.Section title={snapshot ? `Synced ${new Date(snapshot.updated).toLocaleString()}` : "Azure DevOps"}>
        {problem && <MenuBarExtra.Item icon={Icon.ExclamationMark} title={problem} />}
        <MenuBarExtra.Item icon={Icon.ArrowClockwise} title="Refresh Now" onAction={() => void run()} />
        <MenuBarExtra.Item
          icon={Icon.Code}
          title="Browse Pull Requests"
          onAction={() => launchCommand({ name: "pull-requests", type: LaunchType.UserInitiated })}
        />
        <MenuBarExtra.Item
          icon={Icon.List}
          title="Browse Pipelines"
          onAction={() => launchCommand({ name: "pipelines", type: LaunchType.UserInitiated })}
        />
      </MenuBarExtra.Section>
      <MenuBarExtra.Section title={`Actionable Requests (${requests.length})`}>
        {requests.slice(0, 10).map((row) => (
          <MenuBarExtra.Item
            key={row.key}
            title={`${row.title} — ${row.state}`}
            subtitle={row.check}
            icon={statusIcon(row)}
            onAction={() => open(row.url)}
          />
        ))}
      </MenuBarExtra.Section>
      <MenuBarExtra.Section title={`Pull Requests (${reviewCount})`}>
        {snapshot?.reviews.slice(0, 8).map((pr) => (
          <MenuBarExtra.Item
            key={pr.key}
            title={`${pr.title} — ${pr.repository}`}
            subtitle={reviewLabel(pr)}
            onAction={() => open(pr.url)}
          />
        ))}
      </MenuBarExtra.Section>
      <MenuBarExtra.Section title="Recent Pipeline States">
        {pipelineSummary.slice(0, 8).map((row) => (
          <MenuBarExtra.Item
            key={row.key}
            title={`${row.title} — ${row.state}`}
            icon={statusIcon(row)}
            onAction={() => open(row.url)}
          />
        ))}
      </MenuBarExtra.Section>
      <MenuBarExtra.Section title="Settings and Capabilities">
        {snapshot?.notes.map((note) => (
          <MenuBarExtra.Item key={note} title={note} />
        ))}
        {snapshot && (
          <MenuBarExtra.Item title="Open Project in Azure DevOps" onAction={() => open(snapshot.projectUrl)} />
        )}
        <MenuBarExtra.Item icon={Icon.Gear} title="Open Extension Preferences" onAction={openExtensionPreferences} />
      </MenuBarExtra.Section>
    </MenuBarExtra>
  );
}
