import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { format, resolveConfig } from "prettier";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function exportStore(destination) {
  const target = resolve(destination);
  await mkdir(target, { recursive: true });
  if ((await readdir(target)).length) throw new Error("The Store export directory must be empty.");

  const readJSON = async (path) => JSON.parse(await readFile(join(root, path), "utf8"));
  const manifest = await readJSON("package.json");
  const lock = await readJSON("package-lock.json");
  const tsconfig = await readJSON("tsconfig.json");
  const metadata = await readJSON("store.json");
  const options = await resolveConfig(join(root, "package.json"));

  for (const path of [
    "src",
    "assets",
    "media",
    "README.md",
    "CHANGELOG.md",
    "PRIVACY.md",
    "eslint.config.mjs",
    ".gitignore",
    ".npmrc",
    ".prettierignore",
    ".prettierrc.json",
  ]) {
    await cp(join(root, path), join(target, path), { recursive: true });
  }
  await mkdir(join(target, "metadata"));
  for (const screenshot of metadata.screenshots) {
    await cp(join(root, "metadata", screenshot), join(target, "metadata", screenshot));
  }

  delete manifest.version;
  manifest.scripts = {
    dev: "ray develop",
    build: manifest.scripts.build,
    lint: "ray lint",
    "fix-lint": "ray lint --fix",
    publish: "npx @raycast/api@latest publish",
  };
  delete lock.version;
  delete lock.packages[""].version;
  tsconfig.include = ["src", "raycast-env.d.ts"];

  for (const [path, data] of Object.entries({
    "package.json": manifest,
    "package-lock.json": lock,
    "tsconfig.json": tsconfig,
  })) {
    await writeFile(join(target, path), await format(JSON.stringify(data), { ...options, parser: "json" }));
  }
  await cp(join(root, "help.md"), join(target, "help.md"));
  return target;
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with status ${code}`))));
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const publish = args.includes("--publish");
  const destinations = args.filter((arg) => arg !== "--publish");
  if (destinations.length > 1 || destinations.some((arg) => arg.startsWith("-"))) {
    throw new Error("Usage: npm run export:store -- [empty-directory] [--publish]");
  }
  const destination = destinations[0] ?? (await mkdtemp(join(tmpdir(), "azure-devops-store-")));
  const target = await exportStore(destination);
  process.stdout.write(`Store export: ${target}\n`);
  if (publish) {
    await symlink(join(root, "node_modules"), join(target, "node_modules"), "dir");
    await run("git", ["init", "--quiet"], target);
    await run("git", ["add", "."], target);
    await run(
      "git",
      [
        "commit",
        "--quiet",
        "-m",
        "chore: prepare Raycast Store submission",
        "-m",
        "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>",
      ],
      target,
    );
    await run(join(root, "node_modules", ".bin", "ray"), ["publish"], target);
  }
}
