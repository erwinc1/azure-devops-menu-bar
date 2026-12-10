# Store screenshots

Use genuine captures made on macOS with Raycast. Do not publish the fixture as a screenshot or substitute generated UI. Run `npm ci`, then `npm run dev:demo` from the repository; it creates and watches an isolated development extension with no required PAT prompt, no polling, no event HUDs and synthetic content. Its temporary path is printed. Synthetic preference defaults preserve the generated preference types without requiring real credentials. The source checkout's demo module always exports `undefined`; the fixture is copied only into the separate development build and is additionally gated on `environment.isDevelopment`.

The isolated demo initially favorites the first fixture repository (**Relay**) so its star and the divider before other repositories appear in captures. Saved favorite choices still take precedence; ordinary development and distribution builds do not receive demo favorites.

1. Assign a hotkey to Raycast's **Capture Window** command. In its preferences pick a high-contrast wallpaper that will be the same for all shots. Quit or hide unrelated apps and unrelated menu-bar items; ensure no identifying menu-bar details are visible.
2. Launch the isolated development commands in Raycast. For companion-window shots, press the Capture Window hotkey and enable **Save to Metadata**. Raycast Window Capture does not capture macOS menu popovers; capture the open demo menu and repository submenu with macOS screenshot tools instead. For the setup screenshot, open an unconfigured non-demo command and leave all account and credential fields empty. The demo has no required preferences, so it does not show the setup form.
3. Copy the saved PNGs from the demo's `metadata/` to this `metadata/` directory and use these names:

   | File                | Composition                                                          |
   | ------------------- | -------------------------------------------------------------------- |
   | `menu-bar.png`      | Native desktop capture showing the menu-bar item and its open menu   |
   | `pull-requests.png` | PR evidence showing a repository/assignment filter and matching rows |
   | `pipelines.png`     | Actionable requests and recent build results in the Pipelines list   |
   | `setup.png`         | Empty preferences onboarding form with connection and PAT scope help |

4. Verify all captures are **2000 × 1250**, **16:10**, PNG. Inspect them for accidentally visible account, tenant, network or device data. `npm run check:store` validates required file presence and dimensions, but does not check padding or background consistency. In a Raycast extensions checkout, also run `python3 scripts/check_metadata_images.py extensions/azure-devops-menu-bar` with the validator's NumPy/Pillow dependencies installed. Stop the demo watcher and remove the isolated demo from Raycast when done.

For the lead Store screenshot, use a real desktop capture with the synthetic demo's menu-bar item above its open menu, following the [Pomodoro Store screenshot](https://www.raycast.com/asubbotin/pomodoro) as a layout reference. The repository submenu may also be open. Keep their native placement. Use a tight top-right crop that keeps the menu-bar item and complete menu prominent, removing excess wallpaper without clipping either. Crop and scale the capture uniformly to **2000 × 1250** as needed; do not detach the menus, add a companion window or fabricate a window frame. Use the same **Golden Gate Sunset** wallpaper and hide unrelated apps, widgets, menu-bar items and personal data before capturing.

Pomodoro's menu-bar image was added in December 2022, before the image validator was introduced in June 2026. Its published menu image also fails the current validator. Report this discrepancy explicitly if a native menu-only capture is rejected; do not add a Raycast window merely to satisfy the detector.

Use these metadata screenshots in the PR description.
