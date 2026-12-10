import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exportStore } from "../scripts/export-store.mjs";

test("Store export keeps runtime and user docs without source-repository tooling", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "azure-devops-export-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await exportStore(directory);
  const files = await readdir(directory, { recursive: true });
  assert.deepEqual(
    files.filter((path) => path.startsWith("src/")).sort(),
    (await readdir(new URL("../src/", import.meta.url), { recursive: true })).map((path) => `src/${path}`).sort(),
  );
  for (const path of [
    "src/menu-bar.tsx",
    "src/ui.tsx",
    "assets/icon.png",
    "metadata/menu-bar.png",
    "README.md",
    "CHANGELOG.md",
    "help.md",
    "PRIVACY.md",
    "package-lock.json",
  ]) {
    assert.ok(files.includes(path), `Missing Store file: ${path}`);
  }
  assert.ok(
    files.every(
      (path) =>
        !/^(?:tests|scripts|fixtures|docs)(?:\/|$)/u.test(path) &&
        !["CONTRIBUTING.md", "SECURITY.md", "THREAT-MODEL.md", "LICENSE", "store.json"].includes(path),
    ),
  );
  assert.deepEqual((await readdir(join(directory, "metadata"))).sort(), [
    "menu-bar.png",
    "pipelines.png",
    "pull-requests.png",
    "setup.png",
  ]);
  const readJSON = async (path) => JSON.parse(await readFile(join(directory, path), "utf8"));
  const manifest = await readJSON("package.json");
  const lock = await readJSON("package-lock.json");
  assert.equal(manifest.version, undefined);
  assert.deepEqual(Object.keys(manifest.scripts).sort(), ["build", "dev", "fix-lint", "lint", "publish"]);
  assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
  assert.deepEqual(lock.packages[""].devDependencies, manifest.devDependencies);
  assert.deepEqual((await readJSON("tsconfig.json")).include, ["src", "raycast-env.d.ts"]);
  assert.match(await readFile(join(directory, "src/demo.ts"), "utf8"), /demoSnapshot.*undefined/u);
});

test("Store export refuses to overwrite a nonempty directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "azure-devops-export-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "keep.txt"), "preserve");
  await assert.rejects(exportStore(directory), /must be empty/u);
  assert.equal(await readFile(join(directory, "keep.txt"), "utf8"), "preserve");
});
