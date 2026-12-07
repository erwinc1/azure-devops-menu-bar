import { Action, ActionPanel, getPreferenceValues, Icon, List } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import type { Prefs } from "./config.ts";
import {
  ageFacet,
  branchName,
  CoreActions,
  distinct,
  FilterList,
  matchesAge,
  matchesSearch,
  reviewLabel,
  useFilters,
  useMonitor,
  voteName,
} from "./ui.tsx";

export default function PullRequests() {
  const { filters, change, selected } = useFilters();
  const { snapshot, loading, run, problem } = useMonitor();
  const [search, setSearch] = useState("");
  const defaultApplied = useRef(false);
  const reviews = snapshot?.reviews ?? [];
  useEffect(() => {
    if (!snapshot || defaultApplied.current) return;
    defaultApplied.current = true;
    const pref = getPreferenceValues<Prefs>().repository?.trim().toLowerCase();
    const repository = snapshot.reviews.find((pr) =>
      [pr.repository, pr.repositoryId].some((key) => key.toLowerCase() === pref),
    );
    if (repository) change("repo", repository.repository);
  }, [snapshot, change]);
  const facets = [
    { key: "repo", title: "Repository", values: distinct(reviews.map((pr) => pr.repository)) },
    { key: "requirement", title: "Reviewer Requirement", values: ["Required", "Optional"] },
    { key: "assignment", title: "Assignment", values: ["Direct", "Group"] },
    { key: "vote", title: "Review Vote", values: [-10, -5, 0, 5, 10].map(voteName) },
    { key: "draft", title: "Readiness", values: ["Draft", "Ready"] },
    ageFacet,
  ];
  const rows = reviews.filter(
    (pr) =>
      (!filters.repo || pr.repository === filters.repo) &&
      (!filters.draft || (pr.draft ? "Draft" : "Ready") === filters.draft) &&
      matchesAge(pr.date, filters.age) &&
      pr.assignments.some(
        (a) =>
          (!filters.requirement || (a.required ? "Required" : "Optional") === filters.requirement) &&
          (!filters.assignment || (a.kind === "direct" ? "Direct" : "Group") === filters.assignment) &&
          (!filters.vote || voteName(a.vote) === filters.vote),
      ) &&
      matchesSearch(search, pr.title, pr.repository, pr.source, pr.target, pr.author, reviewLabel(pr)),
  );
  const core = <CoreActions run={() => void run()} project={snapshot?.projectUrl} reset={() => change("", "")} />;
  return (
    <List
      isLoading={loading}
      filtering={false}
      onSearchTextChange={setSearch}
      searchBarPlaceholder="Search pull requests"
      searchBarAccessory={<FilterList filters={filters} selected={selected} facets={facets} change={change} />}
    >
      <List.EmptyView
        icon={Icon.Code}
        title={problem ? "Pull Requests Unavailable" : "No Matching Pull Requests"}
        description={problem ?? "Try another filter or wait for a reviewer assignment."}
        actions={<ActionPanel>{core}</ActionPanel>}
      />
      {problem && (
        <List.Section title={problem}>
          <List.Item title="Refresh Status" icon={Icon.ExclamationMark} actions={<ActionPanel>{core}</ActionPanel>} />
        </List.Section>
      )}
      <List.Section title="Review Assignments" subtitle={`${rows.length} of ${reviews.length}`}>
        {rows.map((pr) => (
          <List.Item
            key={pr.key}
            title={pr.title}
            subtitle={pr.repository}
            icon={Icon.Code}
            accessories={[
              {
                text: reviewLabel(pr),
                tooltip: pr.assignments.map((a) => `${a.name ?? a.kind}: ${voteName(a.vote)}`).join("; "),
              },
              { tag: pr.draft ? "Draft" : "Ready", tooltip: `${branchName(pr.source)} → ${branchName(pr.target)}` },
            ]}
            actions={
              <ActionPanel>
                <Action.OpenInBrowser title="Review in Azure DevOps" url={pr.url} />
                {core}
              </ActionPanel>
            }
          />
        ))}
      </List.Section>
    </List>
  );
}
