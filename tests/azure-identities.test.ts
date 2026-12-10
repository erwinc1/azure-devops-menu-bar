import assert from "node:assert/strict";
import { test } from "node:test";
import { currentUser, identityKeys, memberships } from "../src/azure/identity.ts";
import { guid, group1, group2, json, collection, transport, server, client } from "./helpers/azure.ts";

test("identity normalization preserves case-sensitive Graph payloads and normalizes GUIDs and legacy aliases", () => {
  assert.deepEqual(
    identityKeys({
      id: `{${guid.toUpperCase()}}`,
      subjectDescriptor: "aad.MixedCase",
      descriptor: { identityType: "Microsoft.TeamFoundation.Identity", identifier: "S-123" },
    }),
    [`id:${guid}`, "graph:aad.MixedCase", "legacy:microsoft.teamfoundation.identity;s-123"],
  );
  assert.notDeepEqual(identityKeys({ descriptor: "aad.MixedCase" }), identityKeys({ descriptor: "aad.mixedcase" }));
  assert.deepEqual(identityKeys({}), []);
  assert.deepEqual(identityKeys({ descriptor: "" }), []);
  assert.deepEqual(identityKeys({ descriptor: "  " }), ["graph:"]);
  assert.deepEqual(identityKeys({ descriptor: " aad.MixedCase " }), ["graph:aad.MixedCase"]);
  assert.deepEqual(identityKeys({ descriptor: " SID;MixedCase " }), ["legacy:sid;mixedcase"]);
});

test("transitive Graph memberships resolve storage keys, handle loops and match independent reviewer identities", async () => {
  const lookedUp: string[] = [];
  const api = client(
    transport((url) => {
      if (url.pathname.endsWith("connectionData"))
        return json({ authenticatedUser: { id: guid }, authorizedUser: { id: group1 } });
      if (url.searchParams.has("identityIds")) return collection([{ id: guid, subjectDescriptor: "aad.User" }]);
      if (url.searchParams.has("subjectDescriptors"))
        return collection([
          { id: group1, subjectDescriptor: "vssgp.Direct", displayName: "Build Reviewers" },
          { id: group2, subjectDescriptor: "vssgp.Indirect", displayName: "Engineering Reviewers" },
        ]);
      const key = url.pathname.split("/").at(-1)!;
      lookedUp.push(key);
      const parent = key === "aad.User" ? "vssgp.Direct" : key === "vssgp.Direct" ? "vssgp.Indirect" : "vssgp.Direct";
      return collection([{ containerDescriptor: parent }]);
    }),
  );
  const user = await currentUser(api);
  assert.equal(user.id, guid);
  const data = await memberships(api, user);
  assert.deepEqual(
    data.groups.map((group) => group.id),
    [group1, group2],
  );
  assert.deepEqual(lookedUp, ["aad.User", "vssgp.Direct", "vssgp.Indirect"]);
});

test("Server walks nested legacy Identity memberships in batches", async () => {
  const api = client(
    transport((url) => {
      assert.equal(url.hostname, "devops.example.test");
      if (url.searchParams.has("identityIds")) return collection([{ id: guid, memberOf: ["SID;alpha"] }]);
      if (url.searchParams.get("descriptors") === "SID;alpha") {
        return collection([
          { id: group1, descriptor: { identityType: "SID", identifier: "alpha" }, memberOf: ["SID;beta"] },
        ]);
      }
      return collection([{ id: group2, descriptor: "SID;beta", memberOf: ["sid;ALPHA"] }]);
    }),
    server,
  );
  assert.deepEqual(
    (await memberships(api, { id: guid })).groups.map((group) => group.id),
    [group1, group2],
  );
});
