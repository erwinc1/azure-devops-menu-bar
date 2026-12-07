# Contributing

Use macOS, current Raycast 2, and `nvm use`. Run `npm ci` and `npm run dev`. For screenshots, use only the isolated fixture build described in [metadata](metadata/README.md).

Run the verification commands in the [README](README.md) before opening a PR. Update tests for API changes using documented, sanitized payloads, and include the scope/platform implications. Do not add mutation endpoints, background listeners, third-party telemetry, broad PAT scopes, or runtime helper binaries. Report security concerns privately using [SECURITY.md](SECURITY.md).
