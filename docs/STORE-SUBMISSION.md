# Raycast Store submission checklist

- [ ] Confirm Store placement under Raycast's overlap guidance with the Azure DevOps Repositories Search maintainers or reviewers.
- [ ] Set `author` in `package.json` to the submitting Raycast account username. Store lint verifies this against Raycast.
- [ ] Review the dependency tree with an up-to-date advisory feed before submission. Keep direct versions pinned and commit the lockfile.
- [ ] Verify the current manifest and Store rules, MIT, npm lockfile, `Developer Tools`, macOS-only support, and original icon. Review Microsoft and Raycast terms.
- [ ] Smoke-test in Raycast on macOS using a disposable test project on **both** Services and Server 2022.1+: direct/nested group reviewers, project pagination, pipelines with and without runs, denial and opt-in for classic Releases, approval correlation limits, a throttled background refresh, and a failed refresh retaining complete state. Use only dedicated scoped credentials; revoke them after testing.
- [ ] Capture all three final screenshots using [these instructions](../metadata/README.md).
- [ ] `npm ci`, `npm run format:check`, `npm run lint`, `npm run build`, `npm run typecheck`, `npm test`, `npm run check:store`, `npx ray lint`. Build before type-checking a fresh checkout to generate preference types. Open the distribution build in Raycast before review.
- [ ] Inspect a Store-only export with `npm run export:store -- /path/to/empty-directory`. Build and lint the export as well as the source; tests, fixtures, and contributor tooling must remain in this repository rather than the submitted extension.
- [ ] Submit via the documented [Raycast extensions repository](https://github.com/raycast/extensions) review flow. Use the extension directory convention, include its assets and user documentation, and leave private data out of the PR. `npm run publish` runs the Store gate and publishes an isolated export, not the source checkout.
