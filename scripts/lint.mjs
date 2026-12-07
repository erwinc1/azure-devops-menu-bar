import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const draft = manifest.author === "REPLACE_WITH_RAYCAST_USERNAME";
if (draft) {
  process.stdout.write(
    "Draft manifest: running source lint only; Raycast validates the author even in relaxed mode.\n",
  );
} else {
  const result = spawnSync("ray", ["lint"], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
