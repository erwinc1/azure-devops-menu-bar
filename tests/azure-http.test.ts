import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { ApiError, mapBounded } from "../src/azure/http.ts";
import { prefs, json, collection, transport, server, client } from "./helpers/azure.ts";

test("version incompatibility retries and remembers a working version; permission failures don't retry", async () => {
  const seen: (string | null)[] = [];
  const api = client(
    transport((url) => {
      const version = url.searchParams.get("api-version");
      seen.push(version);
      if (version === "9.2") return json({ typeKey: "VssVersionNotSupportedException" }, 400);
      return json({ state: "ok" });
    }),
    { ...server, apiVersions: "build=9.2" },
  );
  assert.deepEqual((await api.get("build", "test", z.object({ state: z.string() }))).data, { state: "ok" });
  assert.deepEqual(seen, ["9.2", "7.0"]);
  let denied = 0;
  await assert.rejects(
    client(transport(() => (denied++, json({}, 403)))).get("build", "test", z.object({})),
    (error: ApiError) => error.status === 403,
  );
  assert.equal(denied, 1);
});

test("version discovery is reused within a refresh", async () => {
  const seen: (string | null)[] = [];
  const api = client(
    transport((url) => {
      const version = url.searchParams.get("api-version");
      seen.push(version);
      return version === "7.1" ? json({ typeKey: "VssResourceVersionNotSupportedException" }, 400) : json({});
    }),
  );
  await api.get("build", "one", z.object({}));
  await api.get("build", "two", z.object({}));
  assert.deepEqual(seen, ["7.1", "7.0", "7.0"]);
});

test("HTTP 400 identifies the rejected request and surfaces Azure's structured error", async () => {
  const api = client(
    transport(() =>
      json({ typeKey: "InvalidBuildQueryException", message: "Invalid status filter.\r\nUse a supported value." }, 400),
    ),
  );
  await assert.rejects(
    api.get("build", "build/builds", z.object({}), {
      project: true,
      query: { statusFilter: "inProgress,notStarted", continuationToken: "opaque-page-token" },
    }),
    (error: ApiError) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /^build: Azure DevOps returned HTTP 400 for GET \/_apis\/build\/builds\?/u);
      assert.match(error.message, /statusFilter=inProgress%2CnotStarted/u);
      assert.match(error.message, /api-version=7\.1/u);
      assert.match(error.message, /continuation page/u);
      assert.match(error.message, /InvalidBuildQueryException.*Invalid status filter\. Use a supported value\./u);
      assert.doesNotMatch(error.message, /opaque-page-token|Project%20Atlas/u);
      return true;
    },
  );
});

test("HTTP 400 omits credential echoes and does not surface unstructured response bodies", async () => {
  const basic = Buffer.from(`:${prefs.pat}`).toString("base64");
  const bare = Buffer.from(prefs.pat).toString("base64");
  const continuationToken = "opaque&page";
  for (const response of [
    ...[prefs.pat, basic, bare, encodeURIComponent(continuationToken)].map((echo) =>
      json({ typeKey: "BadRequest", message: `Rejected value: ${echo}` }, 400),
    ),
    new Response(`<html>${prefs.pat}</html>`, { status: 400 }),
  ]) {
    await assert.rejects(
      client(transport(() => response)).get("build", "build/definitions", z.object({}), {
        query: { continuationToken },
      }),
      (error: ApiError) => {
        assert.match(error.message, /GET \/_apis\/build\/definitions\?api-version=7\.1/u);
        assert.ok(
          !error.message.includes(prefs.pat) && !error.message.includes(basic) && !error.message.includes(bare),
        );
        assert.doesNotMatch(error.message, /<html>|Rejected value:|opaque(?:&|%26)page/u);
        return true;
      },
    );
  }
});

test("HTTP 400 bounds the displayed Azure message", async () => {
  const api = client(transport(() => json({ message: "x".repeat(500) }, 400)));
  await assert.rejects(api.get("build", "build/definitions", z.object({})), /7\.1\. x{400}\.\.\.$/u);
});

test("response shape errors identify the request and field types without exposing values", async () => {
  const row = { status: "private-invalid-value" };
  for (const [payload, location] of [
    [{ value: [row] }, /value\[0\]\.status/u],
    [[row], /\[0\]\.status/u],
  ] as const) {
    const api = client(transport(() => json(payload)));
    await assert.rejects(
      api.list("build", "build/builds", z.object({ status: z.number() }), { query: { statusFilter: "completed" } }),
      (error: ApiError) => {
        assert.match(error.message, /unexpected response shape \(HTTP 200\) for GET \/_apis\/build\/builds\?/u);
        assert.match(error.message, /statusFilter=completed&api-version=7\.1/u);
        assert.match(error.message, location);
        assert.match(error.message, /expected number, received string/u);
        assert.doesNotMatch(error.message, /private-invalid-value/u);
        return true;
      },
    );
  }
});

test("transport is GET-only, refuses redirects, and redacts PATs from server and network errors", async () => {
  let requests = 0;
  const api = client(
    transport((url, init) => {
      requests++;
      assert.equal(url.hostname, "dev.azure.com");
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "manual");
      assert.match(String(new Headers(init?.headers).get("authorization")), /^Basic /u);
      return new Response(null, { status: 302, headers: { location: "https://external.example.test" } });
    }),
  );
  await assert.rejects(api.get("build", "test", z.object({})), /redirects are blocked/u);
  assert.equal(requests, 1);
  for (const fetch of [
    transport(() => json({ message: prefs.pat }, 400)),
    transport(() => json({ title: prefs.pat })),
    transport(() => {
      throw new Error(prefs.pat);
    }),
  ]) {
    await assert.rejects(client(fetch).get("build", "test", z.object({ title: z.string() })), (error: Error) => {
      assert.ok(!String(error.stack).includes(prefs.pat));
      return true;
    });
  }
});

test("token and offset pagination, including Azure returning fewer results than requested", async () => {
  const tokenApi = client(
    transport((url) =>
      url.searchParams.has("continuationToken")
        ? collection(["B"])
        : collection(["A"], { "x-ms-continuationtoken": "two&part" }),
    ),
  );
  assert.deepEqual(await tokenApi.list("build", "items", z.string(), { paging: "token" }), ["A", "B"]);
  const offsetApi = client(
    transport((url) => {
      const skip = url.searchParams.get("$skip");
      return collection(skip === "0" ? ["A"] : skip === "1" ? ["B"] : []);
    }),
  );
  assert.deepEqual(await offsetApi.list("git", "items", z.string(), { paging: "offset" }), ["A", "B"]);
  await assert.rejects(
    client(transport(() => collection(["A"], { "x-ms-continuationtoken": "loop" }))).list(
      "build",
      "items",
      z.string(),
      { paging: "token" },
    ),
    /repeated continuation token/u,
  );
});

test("concurrency is bounded and output ordering is deterministic", async () => {
  let inflight = 0;
  let peak = 0;
  const output = await mapBounded(
    [1, 2, 3, 4, 5],
    async (index) => {
      peak = Math.max(peak, ++inflight);
      await new Promise((resolve) => setTimeout(resolve, 8 - index));
      inflight--;
      return index * 2;
    },
    2,
  );
  assert.equal(peak, 2);
  assert.deepEqual(output, [2, 4, 6, 8, 10]);
});
