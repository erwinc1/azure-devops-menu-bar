# Azure DevOps Menu Bar

A read-only macOS Raycast extension for Azure DevOps Services and Azure DevOps Server 2022.1+. See assigned pull requests, pipeline state, and actionable requests without keeping Azure DevOps open. Decisions and changes happen in Azure DevOps, not in the extension. This project is not affiliated with Microsoft or Raycast.

## Setup

1. Install current **Raycast 2 for macOS**. From source, run `nvm install`, `nvm use`, `npm ci`, and `npm run dev`. Sign into Raycast for extension development. Keep the watcher running during development.
2. In Azure DevOps, open **User settings → Personal access tokens → New Token**. Choose one organization/collection, a short expiration, and the scopes below. Do not use full access. See Microsoft's [PAT setup instructions](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate).
3. Open **Azure DevOps Menu Bar** in Raycast and complete the preferences:

   | Preference                 | Azure DevOps Services                                  | Azure DevOps Server 2022.1+                                                                                    |
   | -------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
   | Platform                   | Azure DevOps Services                                  | Azure DevOps Server 2022.1+                                                                                    |
   | Organization or Collection | `contoso` for `https://dev.azure.com/contoso`          | `DefaultCollection` for `https://devops.example.com/tfs/DefaultCollection`                                     |
   | Server Base URL            | Leave blank                                            | `https://devops.example.com/tfs` — include any virtual directory and port, but omit the collection and project |
   | Project                    | Exact name or project GUID                             | Exact name or project GUID                                                                                     |
   | Personal Access Token      | Paste it in the password field                         | Paste a PAT made on that Server in the password field                                                          |
   | Preferred Repository       | Optional name or GUID; sets the initial PR filter only | Same                                                                                                           |

4. Leave API overrides blank. The background minimum is 10 minutes by default. Use **Open Extension Preferences** from any command to switch projects, update the PAT, or change alerts. Enable background refresh in Raycast's menu-bar command settings if disabled.

Server must be reachable via HTTPS with a trusted certificate and PAT authentication enabled. [Microsoft requires IIS Basic Authentication to be disabled for PATs](https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate). The extension does not configure proxies, proxy authentication, NTLM/Kerberos, or private certificate authorities. Use your organization's supported network and documented Azure licensing arrangement.

### PAT scopes

| Azure DevOps UI scope | REST scope     | When needed                                                                                                                                       |
| --------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code (Read)           | `vso.code`     | Required. Active PRs, reviewers, and repository fallback.                                                                                         |
| Identity (Read)       | `vso.identity` | Required for membership resolution and legacy fallback. Use “Show all scopes” if available.                                                       |
| Build (Read)          | `vso.build`    | Required. Build definitions/runs, timelines and supported YAML approvals.                                                                         |
| Graph (Read)          | `vso.graph`    | Optional for Services; can improve group discovery. The extension uses Identity traversal if Graph is unavailable. On Server use Identity (Read). |
| Release (Read)        | `vso.release`  | Optional. Enables classic definitions, releases, stages, approvals and interventions.                                                             |

PAT scopes do not bypass the user's project and resource ACLs. No environment-management, write, approval, queue, release-management, or permission-granting scope is required or recommended. Some organizations hide UI scopes or forbid PATs; follow your administrator's policy rather than using a full-access token.

## Using the extension

- **Azure DevOps Menu Bar** shows counts for PRs, actionable requests, and pipelines whose newest observed run/stage failed. It links to prioritized items and both list commands. **Refresh Now** bypasses the scheduling minimum.
- **Pull Requests** shows active PRs with a direct or group reviewer match. Author-only PRs are excluded. The dropdown combines filters for repository, requirement, assignment, vote, draft/readiness, and age; terms also search title, repo, authors, branches, and matching groups. Requirement, assignment and vote are evaluated on the same reviewer entry. A group vote is Azure's displayed group vote, not an inferred personal vote.
- **Pipelines** shows actionable requests first, runs and deployments next, and a project-wide inventory of readable definitions, including never-run definitions. Filter by pipeline, branch, status, result, check type, action required, triggering user, and age. **All Results** clears dropdown filters. All actionable rows open Azure DevOps for confirmation and changes.

Alert defaults: direct and group PR assignments, approvals, inferred permissions, interventions, cancellation requests, and failures are on; successful and canceled results are off. Initial sync and the first observation of newly enabled approval/release capabilities are quiet. Both list refreshes and background menu refreshes use the same state and can detect events. Labels in the menu remain visible independently of whether an alert is enabled.

## Compatibility and limitations

| Feature                            | Services                                                                                                                                                                                                                                                       | Server 2022.1+ / caveats                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active PRs                         | Project-wide reviewer query first; active candidates for group matching                                                                                                                                                                                        | Falls back to project-wide unfiltered review candidates, then repository-level paging if the project route is unavailable                                                                                                                                                                                                                                                  |
| Membership                         | Graph upward traversal plus Identity alias resolution, or legacy Identity traversal                                                                                                                                                                            | Identity traversal; only memberships exposed by Azure DevOps are visible. Azure/AD directory memberships not surfaced to Azure DevOps cannot be inferred.                                                                                                                                                                                                                  |
| YAML and classic build monitoring  | Build definitions and builds cover both. Shows queued/live runs and up to 20 completed runs per definition                                                                                                                                                     | Same, subject to read ACLs and paging/time limits. Not an archival history viewer.                                                                                                                                                                                                                                                                                         |
| YAML approvals and checks          | Public project approvals query where exposed; its response has no documented run ID or run UI URL, so generic approval rows open the project pipeline page                                                                                                     | May not be exposed. Uses run/timeline confirmation where available. A resource's [check configuration API](https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/check-configurations/list) is not a live check execution feed; arbitrary gates and checks cannot be reliably enumerated. “Action required” does not assert the current user can act. |
| Manual validation and cancellation | In-progress Manual Validation tasks surface as interventions; `cancelling` is an already requested cancellation, not a request to click Cancel                                                                                                                 | Same when published in the Build timeline. No generic paused-run decision feed.                                                                                                                                                                                                                                                                                            |
| Permission requests                | Inferred from recognizable authorization errors Azure publishes in validation results or live timelines                                                                                                                                                        | Same. [Pipeline Permissions Get](https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/pipeline-permissions/get) returns permissions for a known resource, not a pending-request queue; silent or localized authorization blocks may not be detectable.                                                                                               |
| Environment deployments            | Lists visible environments and tries the public deployment records endpoint; shows at most the first 25 returned rows per readable environment                                                                                                                 | Legacy endpoint where present. Microsoft documents `vso.environment_manage` for [deployment records](https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/environmentdeployment-records/list); this extension does not ask for the broader scope. On denial, use Azure DevOps Environments and the extension's Build timeline/approval coverage.        |
| Classic Releases                   | Optional Release (Read) probe; inventory, stages for recent releases (30 days) plus older in-progress deployments, pending approvals and visible manual interventions                                                                                          | Same where available. A negative probe is remembered for one day on scheduled runs; manual refresh rechecks. A missing capability appears in the UI, not as a recurring alert.                                                                                                                                                                                             |
| Notifications                      | Public [Raycast feedback](https://developers.raycast.com/api-reference/feedback) exposes HUD, toasts and alerts, not native Notification Center delivery or removal. New events use a transient HUD; persistent action context is the menu and Pipelines view. | Same. macOS can suppress HUD presentation. No helper processes, Notification Center writes, or programmatic removal.                                                                                                                                                                                                                                                       |
| Background scheduling              | Raycast launches at an approximate [10-minute cadence](https://developers.raycast.com/information/lifecycle/background-refresh), potentially delayed by battery, sleep, or app state                                                                           | Same. A setting of 20, 30, or 60 minutes skips ticks until the minimum since the last successful refresh is reached. Polling can miss a short-lived state between ticks.                                                                                                                                                                                                   |

No writes to Azure DevOps, Azure CLI, multiple profiles, telemetry, URL redirects for authenticated requests, or external runtime binaries.

### Troubleshooting

- **401, sign-in HTML, or redirect:** Check expiry, organization, platform, and URL; use the final HTTPS Server base URL. For Server check IIS authentication settings and connectivity. The extension does not follow redirects with a credential.
- **403**: Check both the PAT scopes and the user's project/repository/pipeline rights. Release and environment limits show under **Refresh and Capabilities**; Release (Read) is optional. Do not expand the PAT to full access.
- **PR missing**: Verify it is active and the user or a visible group is explicitly a reviewer. Group data can be cached for 30 minutes. Inspect the vote on the matching Azure reviewer entry.
- **Server API mismatch**: Start with an up-to-date 2022.1 patch or later. Overrides use `family=version`, for example `build=7.0,release=7.0` (families: `connection`, `git`, `identity`, `graph`, `build`, `checks`, `release`, `environment`). The extension retries other documented-version defaults only on explicit version errors. Remove overrides after troubleshooting.
- **Stale snapshot / rate limit**: Inspect the last sync time. The extension discards interrupted or malformed mandatory response sets and retains the previous complete snapshot when safe. Wait before retrying HTTP 429. Large projects can exceed the 250-page safety limit or the 90-second refresh request budget; the extension reports this rather than treating truncated mandatory results as complete.

## Architecture

`src/azure/http.ts` is a GET-only, validated transport with fixed host routing, per-request deadlines, explicit version negotiation, paging, and bounded fan-out. `reviews.ts` resolves the PAT identity and reviewers; `pipelines.ts` combines project inventory, builds, timelines, and optional source capabilities into display rows. `monitor.ts` owns the cross-command SQLite refresh lock, independently expiring membership cache, committed snapshots and persistent event ledger. UI code only renders the normalized data and opens Azure DevOps links.

The transaction commits the snapshot and event fingerprints together before presentation. It favors **at-most-once notification attempts** over duplicate alerts. An interruption between database commit and HUD presentation can lose that HUD; the current request remains visible in the next snapshot. A previously seen logical assignment or event fingerprint will not alert again if it merely disappears and reappears. Restoring only a snapshot cannot rewind the deduplication ledger; restoring or deleting the entire local database can reset the baseline. See [Privacy](PRIVACY.md) and [Threat model](THREAT-MODEL.md).

## Versions and documentation

Verified **2026-12-07** against npm, the Node distribution index and the linked upstream documents:

| Item                                                                                                                                                                                                                                 | Verified or pinned                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@raycast/api`](https://www.npmjs.com/package/@raycast/api)                                                                                                                                                                         | `2.15.1`, stable npm `latest`; CLI requires Node `>=22.22.2`                                                                                                                          |
| [Node LTS distribution](https://nodejs.org/dist/index.json)                                                                                                                                                                          | `26.14.0` (Lithium) and bundled npm `11.21.3`, pinned via `.nvmrc`                                                                                                                    |
| [Raycast Getting Started](https://developers.raycast.com/basics/getting-started)                                                                                                                                                     | Generic docs: Node ≥22.14, npm ≥7, Raycast ≥1.26.0. Use current Raycast 2 for this extension.                                                                                         |
| [Raycast API changelog](https://developers.raycast.com/misc/changelog)                                                                                                                                                               | API 2.10 introduced the Node 26 and React 19.3.1 runtime. The installed Raycast 2.15.1 bundles Node 26.13.1.                                                                          |
| [Manifest docs](https://developers.raycast.com/information/manifest), [live schema](https://www.raycast.com/schemas/extension.json)                                                                                                  | macOS-only manifest, three commands, `10m` menu interval and password preference                                                                                                      |
| [Store preparation](https://developers.raycast.com/basics/prepare-an-extension-for-store), [guidelines](https://manual.raycast.com/extensions-guidelines)                                                                            | MIT, account author, npm lockfile, metadata visuals, and Store review process                                                                                                         |
| [Azure REST versioning](https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rest-api-versioning), [Server 2022.1 release notes](https://learn.microsoft.com/en-us/azure/devops/server/release-notes/azuredevops2022u1) | Services defaults to `7.1` (or the endpoint's documented preview). Server starts with `7.0` (or corresponding preview), with `7.1` fallback after explicitly reported version errors. |

Primary operation references: [project PRs](https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests/get-pull-requests-by-project), [Graph memberships](https://learn.microsoft.com/en-us/rest/api/azure/devops/graph/memberships/list), [legacy Identities](https://learn.microsoft.com/en-us/rest/api/azure/devops/ims/identities/read-identities), [Build definitions](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/definitions/list), [builds](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/list), [timeline](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/timeline/get), [YAML approval query](https://learn.microsoft.com/en-us/rest/api/azure/devops/approvalsandchecks/approvals/query), [classic releases](https://learn.microsoft.com/en-us/rest/api/azure/devops/release/releases/list), [classic approvals](https://learn.microsoft.com/en-us/rest/api/azure/devops/release/approvals/list), and [manual interventions](https://learn.microsoft.com/en-us/rest/api/azure/devops/release/manual-interventions/list).

Reviewed [Microsoft Azure terms](https://azure.microsoft.com/en-us/support/legal/) and the [Azure DevOps Server licensing reference](https://visualstudio.microsoft.com/license-terms). Use authenticated documented REST APIs only within your organization's rights, agreement, and project permissions; no scraping or service redistribution. The existing [Azure DevOps Repositories Search extension](https://www.raycast.com/willem_van_lent/ado-search) already offers PRs in the menu bar and pipeline search. Confirm with the Store maintainers whether reviewer-only assignment monitoring, run states and event deduplication warrant a separate listing or should be contributed to that extension instead.

## Development and verification

```sh
nvm install
nvm use
npm ci
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
npm run check:store
```

Tests use synthetic responses and local temporary SQLite databases, not a real PAT. `npm run lint` uses Raycast's ESLint configuration in the draft, and adds strict Raycast CLI lint once the author is set (the CLI validates the account even in relaxed mode). `npm run check:store` deliberately fails in the draft. `npm run build` is an optimized distribution build.

The verification registry reported high/critical advisories for transitive dependencies of the Raycast CLI and lint toolchain. Treat advisory triage, any required dependency updates, and the two live Azure smoke tests as release gates. Passing source checks is not evidence that the dependency tree is clear or that a self-hosted server has been verified.

## Repository map

```text
assets/               Original Store icon
docs/                 Store checklist
fixtures/             Synthetic screenshot data
metadata/             Screenshot capture instructions and final PNG destination
scripts/              Demo, lint and Store validation
src/azure/            Azure transport, reviewer discovery, pipeline adapters
src/                  Three commands, shared UI, configuration, monitor and demo gate
tests/                Mock Azure API, SQLite state and Store metadata tests
.github/              CI, Dependabot, issue templates and PR template
```

## Publish and submit

Do not publish from the draft. The unresolved account handle is in `package.json` (`author`); the GitHub owner is centralized in `store.json` (`githubOwner`). The repository slug is the manifest `name`; the canonical URL will be `https://github.com/<githubOwner>/<name>` once hosted. Final captures belong in `metadata/`. Follow the [Store submission checklist](docs/STORE-SUBMISSION.md) and [capture instructions](metadata/README.md).
