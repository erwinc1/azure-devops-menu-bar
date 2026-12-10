import { z } from "zod";
import { normalizeId } from "../../src/azure/identity.ts";
import { needsReview } from "../../src/azure/reviews.ts";
import * as pipelineData from "../../src/pipeline-state.ts";
import { configure, digest, UserError } from "../../src/config.ts";
import { load, hookState } from "./ui-harness.mjs";

export async function displayHarness({
  cache = new Map(),
  storage = new Map(),
  demo,
  isDevelopment = Boolean(demo),
  prefs = { platform: "services", organization: "test", project: "Main", pat: "synthetic-pat" },
  save = async (key, value) => storage.set(key, value),
  read = async (key) => storage.get(key),
} = {}) {
  const hooks = hookState();
  const { cells } = hooks;
  const pending = new Set();
  const failures = [];
  const stubs = {
    "@raycast/api": {
      environment: { isDevelopment },
      Cache: class {
        get(key) {
          return cache.get(key);
        }
        set(key, value) {
          cache.set(key, value);
        }
      },
      LocalStorage: { getItem: read, setItem: save },
      getPreferenceValues: () => prefs,
      Icon: {
        Clock: "clock",
        List: "list",
        CheckCircle: "success",
        ExclamationMark: "warning",
        XMarkCircle: "canceled",
      },
    },
    "@raycast/utils": {
      showFailureToast: async (error, options) => failures.push({ error, ...options }),
      usePromise: (fn, _args, options) => {
        const index = hooks.next();
        const initial = !(index in cells);
        const state = (cells[index] ??= {});
        const revalidate = () => {
          state.isLoading = true;
          const task = (async () => {
            try {
              state.data = await fn();
              state.error = undefined;
            } catch (error) {
              state.error = error;
              options?.onError?.(error);
            } finally {
              state.isLoading = false;
            }
          })();
          pending.add(task);
          task.finally(() => pending.delete(task));
          return task;
        };
        if (initial) revalidate();
        return { ...state, revalidate };
      },
    },
    react: { useState: hooks.useState, useRef: hooks.useRef, useCallback: (fn) => fn, useEffect: () => {} },
    "./pipeline-state.ts": pipelineData,
    "./azure/reviews.ts": { needsReview },
    "../azure/identity.ts": { normalizeId },
    "../config.ts": { configure, digest, UserError },
    "../demo.ts": { demoSnapshot: demo },
    zod: { z },
  };
  const ui = Object.assign(
    {},
    await load("ui.tsx", stubs),
    await load("hooks/use-visibility.ts", stubs),
    await load("hooks/use-favorite-repositories.ts", stubs),
  );
  return {
    ui,
    cache,
    storage,
    failures,
    render(fn) {
      hooks.reset();
      return fn(ui);
    },
    async settle() {
      while (pending.size) await Promise.all([...pending]);
    },
  };
}
