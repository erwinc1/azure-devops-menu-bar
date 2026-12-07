# Raycast Store submission checklist

- [ ] Confirm Store placement under Raycast's overlap guidance with the Azure DevOps Repositories Search maintainers or reviewers.
- [ ] Replace `package.json` → `author` with your Raycast account username. Store lint verifies this against Raycast.
- [ ] Replace `store.json` → `githubOwner` with the actual public GitHub owner. Publish the project named `azure-devops-menu-bar`; enable private vulnerability reporting. For a new repository, from this checkout run `gh repo create <githubOwner>/azure-devops-menu-bar --public --source=. --remote=origin --push` after verifying the active GitHub account.
- [ ] Review the dependency tree with an up-to-date advisory feed before submission. Keep direct versions pinned and commit the lockfile.
- [ ] Verify the current manifest and Store rules, MIT, npm lockfile, `Developer Tools`, macOS-only support, original icon, and exactly three commands. Review Microsoft and Raycast terms.
- [ ] Smoke-test in Raycast on macOS using a disposable test project on **both** Services and Server 2022.1+: direct/nested group reviewers, project pagination, pipelines with and without runs, denial and opt-in for classic Releases, approval correlation limits, a throttled background refresh, and a failed refresh retaining complete state. Use only dedicated scoped credentials; revoke them after testing.
- [ ] Capture all three final screenshots using [these instructions](../metadata/README.md).
- [ ] `npm ci`, `npm run format:check`, `npm run lint` (strict once the author is set), `npm run typecheck`, `npm test`, `npm run build`, `npm run check:store`. Open the distribution build in Raycast before review.
- [ ] Submit via the documented [Raycast extensions repository](https://github.com/raycast/extensions) review flow. Use the extension directory convention, include its assets and documentation, and leave private data out of the PR. `npm run publish` runs the Store gate first.
