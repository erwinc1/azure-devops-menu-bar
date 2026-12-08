# Store screenshots

The final images must be captured on macOS with Raycast. Do not publish the fixture as a screenshot or substitute generated UI. Run `npm ci`, then `npm run dev:demo` from the repository; it creates and watches an isolated development extension with no required PAT prompt, no polling, no event HUDs and synthetic content. Its temporary path is printed. Synthetic preference defaults preserve the generated preference types without requiring real credentials. The source checkout's demo module always exports `undefined`; the fixture is copied only into the separate development build and is additionally gated on `environment.isDevelopment`.

1. Assign a hotkey to Raycast's **Capture Window** command. In its preferences pick a high-contrast wallpaper that will be the same for all shots. Quit or hide unrelated apps and unrelated menu-bar items; ensure no identifying menu-bar details are visible.
2. Launch the isolated development commands in Raycast and compose each shot below. Press the Capture Window hotkey and enable **Save to Metadata**. For the setup screenshot, open an unconfigured non-demo command and leave all account and credential fields empty. The demo has no required preferences, so it does not show the setup form.
3. Copy the saved PNGs from the demo's `metadata/` to this `metadata/` directory and use these names:

   | File                | Composition                                                                                |
   | ------------------- | ------------------------------------------------------------------------------------------ |
   | `menu-bar.png`      | Open menu and repository submenu showing requests, NEW, votes, and required-check warnings |
   | `pull-requests.png` | PR evidence showing a repository/assignment filter and matching rows                       |
   | `pipelines.png`     | Actionable requests and recent build results in the Pipelines list                         |
   | `setup.png`         | Empty preferences onboarding form with connection and PAT scope help                       |

4. Verify all captures are **2000 × 1250**, **16:10**, PNG. Inspect them for accidentally visible account, tenant, network or device data. `npm run check:store` validates required file presence and dimensions, but does not check padding or background consistency. Stop the demo watcher and remove the isolated demo from Raycast when done.

For the lead Store screenshot, capture the synthetic demo's open menu and repository submenu at the highest available resolution. Compose only the real captured menus on a **2000 × 1250** canvas using the same macOS **Golden Gate Sunset** wallpaper as the other Store screenshots. Preserve the menus' aspect ratio; do not reconstruct or generate UI. Exclude unrelated apps, widgets, menu-bar details, and personal data. Do not place an unprocessed whole-desktop capture in `metadata/`.

Use these metadata screenshots in the PR description. A separate native menu capture is not required.
