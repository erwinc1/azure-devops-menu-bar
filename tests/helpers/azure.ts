import { Azure } from "../../src/azure/http.ts";
import { configure, type Prefs } from "../../src/config.ts";

export const prefs: Prefs = {
  platform: "services",
  organization: "sample",
  project: "Project Atlas",
  pat: "unit-test-only-not-a-real-token",
};

export const guid = "ec29f62a-190a-413f-b50d-291906fb6aa0";

export const group1 = "163b601d-f96c-4e7a-a813-b331ce3d31aa";

export const group2 = "57db886f-3f41-4ab4-a239-cc229414c09d";

export const now = Date.parse("2026-12-07T12:00:00Z");

export const json = (data: unknown, status = 200, headers = {}) => Response.json(data, { status, headers });

export const collection = (value: unknown[] = [], headers = {}) => json({ value }, 200, headers);

export function transport(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (input, init) => Promise.resolve(handler(new URL(String(input)), init));
}

export const server: Prefs = { ...prefs, platform: "server", baseUrl: "https://devops.example.test:8443/tfs/" };

export function client(fetch: typeof globalThis.fetch, target = prefs) {
  const { pat, ...config } = configure(target);
  return new Azure(config, pat, { fetch });
}

export const viewer = { user: { id: guid }, groups: [{ id: group2, subjectDescriptor: "vssgp.Group" }] };
