import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);

export async function load(path, stubs, globals = {}) {
  const source = await readFile(new URL(`../../src/${path}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  runInNewContext(outputText, {
    exports,
    ...globals,
    require: (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      if (name === "react/jsx-runtime") return require(name);
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return exports;
}

export function hookState() {
  const cells = [];
  let cursor = 0;
  const next = () => cursor++;
  return {
    cells,
    next,
    reset: () => (cursor = 0),
    useState(initial) {
      const index = next();
      if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
      return [cells[index], (value) => (cells[index] = typeof value === "function" ? value(cells[index]) : value)];
    },
    useRef(initial) {
      const index = next();
      cells[index] ??= { current: initial };
      return cells[index];
    },
  };
}
