# Contributing

## Run locally on macOS

Install Raycast 2, sign in, and run these commands from the repository root:

```sh
git clone https://github.com/erwinc1/azure-devops-menu-bar.git
cd azure-devops-menu-bar
nvm install
nvm use
npm ci
npm run dev
```

Keep the development watcher running. **Azure DevOps Menu Bar** adds the macOS menu item. **Pull Requests** and **Pipelines** open searchable views. The commands share the same extension preferences. Nothing is published by `npm run dev`.

## Smoke-test against Azure DevOps

For a Services URL such as `https://dev.azure.com/contoso/Platform%20Tools`, select **Azure DevOps Services**, enter `contoso` as **Organization or Collection**, enter `Platform Tools` as **Project**, and leave **Server Base URL** blank. Use the project name with spaces, not `%20` or the full URL. For Server, follow the [setup instructions](README.md#setup).

Paste a short-lived PAT into Raycast's **Personal Access Token** password field only. Use **Code (Read)**, **Identity (Read)**, and **Build (Read)**; add **Release (Read)** only to test classic releases. Leave **REST API Version Overrides** blank for the first test.

1. Launch **Azure DevOps Menu Bar**, open the menu, and wait for a **Synced** timestamp. The first sync should not show a notification.
2. Compare a known active reviewer assignment in **Pull Requests** and a known run in **Pipelines** with Azure DevOps. Verify that opening an actionable item takes you to Azure DevOps without making a change.
3. In a test project, add a new reviewer assignment, open the menu to sync, and check that the HUD appears once. Reopen the menu to check deduplication.

For screenshots or UI-only development without a PAT, use the [isolated demo](metadata/README.md).

## Code ownership

| Area                                                                                              | Responsibility                                                                                                  |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/menu-bar.tsx`, `src/pull-requests.tsx`, `src/pipelines.tsx`, `src/favorite-repositories.tsx` | Command layout, actions, and favorites navigation within Pull Requests                                          |
| `src/hooks/`                                                                                      | Monitor lifecycle, persisted visibility, and serialized favorite writes                                         |
| `src/ui.tsx`, `src/review-votes.ts`, `src/pipeline-state.ts`                                      | Shared presentation, filters, vote badges, pipeline states, and visibility rules                                |
| `src/azure/identity.ts`, `src/azure/repositories.ts`, `src/azure/reviews.ts`                      | Identity/membership resolution, repository inventory, and PR discovery/checks                                   |
| `src/azure/builds.ts`, `src/azure/releases.ts`, `src/azure/environments.ts`                       | YAML/build, classic-release, and environment discovery; `src/azure/pipelines.ts` aggregates them                |
| `src/azure/http.ts`                                                                               | Read-only transport, shared concurrency limits, pagination, API negotiation, and optional capability reads      |
| `src/monitor.ts`, `src/monitor/`                                                                  | Refresh coordination and cached access; separate storage, event transitions, NEW calculations, and shared types |

Keep network discovery out of presentation helpers and hooks' persistence concerns out of command layouts. Preserve cache keys, persisted shapes, credential boundaries, transaction/savepoint boundaries, request limits, ordering, and error behavior when moving code.

`Store` owns transaction finalization: callers explicitly commit successful work, and closing rolls back any unfinished transaction before releasing the connection. Keep its transaction guard inside `Store` so refresh and badge acknowledgements cannot maintain conflicting lifecycle state.

Tests use Node's built-in runner. Root-level `tests/*.test.ts` and `tests/*.test.mjs` are discovered by `npm test`; `tests/helpers/` contains shared fixtures and the UI VM/hook harness. Suites are grouped by domain so focused checks can run before the full suite:

```sh
node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/azure-*.test.ts
node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/monitor-*.test.ts
node --test --disable-warning=MODULE_TYPELESS_PACKAGE_JSON tests/ui-*.test.mjs
```

Keep scenario assertions with their domain and share only identical harness mechanics. Store export tests verify that every runtime module is included and developer-only files remain excluded.

## Store submission

Tests, demo fixtures, development scripts, and contributor documentation stay in this source repository. `npm run export:store -- /path/to/empty-directory` creates a Store-only extension with the runtime, user documentation, images, build configuration, and lockfile. The export has no tests or developer-only script references.

`npm run publish` checks the screenshots, creates an isolated Store export and Git snapshot, then starts Raycast's interactive publishing flow from that directory. GitHub sign-in is handled by the Raycast CLI. The export path is printed so it can be inspected or reused. Neither command deletes source files. A plain `ray publish` from this source checkout would include developer-only material and must not be used.

When other contributors change the Store extension, merge their changes back into this source repository before making another export.

## Before opening a pull request

Run `npm run format:check`, `npm run lint`, `npm run build`, `npm run typecheck`, and `npm test` before opening a PR. Build before type-checking a fresh checkout so Raycast generates the manifest-derived preference types. Update tests for API changes using documented, sanitized payloads, and include the scope/platform implications. Do not add mutation endpoints, background listeners, third-party telemetry, broad PAT scopes, or runtime helper binaries. Report security concerns privately using [SECURITY.md](SECURITY.md).
