// Tests for security finding B5: an id like "/" must never reach a whole collection.
// No network and no real database: Firebase refs are only built, never read.
//   npm test
import { test, describe, before, after } from "node:test";
import admin from "firebase-admin";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isSafeKey, findUnsafePathArg } from "../src/path-keys.js";

// Point Firebase at a throwaway project name before anything initializes it.
process.env.FIREBASE_PROJECT_ID = "demo-b5-test";
process.env.FIREBASE_DATABASE_URL = "https://demo-b5-test-default-rtdb.firebaseio.com";
delete process.env.SERVICE_ACCOUNT_KEY_PATH;
delete process.env.FIREBASE_UID;
// Any connection attempt goes to a closed local port, never the internet.
process.env.FIREBASE_DATABASE_EMULATOR_HOST = "127.0.0.1:1";
after(async () => {
  await Promise.all(admin.apps.map((a) => a?.delete()));
});

const BAD_IDS = ["/", "//", "", " ", "a/b", "../x", "x.y", "a#b", "a$b", "a[0]", "a]", "line\nbreak", " padded"];
const GOOD_IDS = ["-P9TzMHHFPan_aXjF9tZ", "cc-retro-journal", "command-center", "root", "jobs-in-draft", "abc123", "a:b@c"];

describe("isSafeKey", () => {
  for (const id of BAD_IDS) test(`refuses ${JSON.stringify(id)}`, () => assert.equal(isSafeKey(id), false));
  for (const id of GOOD_IDS) test(`accepts ${JSON.stringify(id)}`, () => assert.equal(isSafeKey(id), true));
  test("refuses non-strings", () => {
    for (const v of [undefined, null, 1, {}, ["a"]]) assert.equal(isSafeKey(v), false);
  });
});

describe("findUnsafePathArg", () => {
  test("flags a bad id in a path argument", () => {
    assert.deepEqual(findUnsafePathArg({ action: "delete", conceptId: "/" }), { name: "conceptId", value: "/" });
  });
  test("flags a bad entry in an id list", () => {
    assert.deepEqual(findUnsafePathArg({ nodeIds: ["ok", "a/b"] }), { name: "nodeIds", value: "a/b" });
  });
  test("ignores free-text fields that may hold slashes on purpose", () => {
    assert.equal(findUnsafePathArg({ refId: "src/index.ts", externalId: "a/b", detail: "/" }), undefined);
  });
  test("ignores absent ids", () => {
    assert.equal(findUnsafePathArg({ action: "list", conceptId: undefined }), undefined);
  });
});

describe("firebase.ts path builders", () => {
  let fb: typeof import("../src/firebase.js");
  before(async () => {
    fb = await import("../src/firebase.js");
    fb.initFirebase();
  });
  const builders: Array<[string, (uid: string, id: string) => unknown]> = [
    ["getConceptRef", (u, i) => fb.getConceptRef(u, i)],
    ["getIdeaRef", (u, i) => fb.getIdeaRef(u, i)],
    ["getJobRef", (u, i) => fb.getJobRef(u, i)],
    ["getDocumentRef", (u, i) => fb.getDocumentRef(u, i)],
    ["getSessionRef", (u, i) => fb.getSessionRef(u, i)],
    ["getForestRef", (u, i) => fb.getForestRef(u, i)],
    ["getTreeRef", (u, i) => fb.getTreeRef(u, i)],
    ["getTreeIndexRef", (u, i) => fb.getTreeIndexRef(u, i)],
    ["getNodeContentRef", (u, i) => fb.getNodeContentRef(u, i)],
    ["getSkillRef", (u, i) => fb.getSkillRef(u, i)],
    ["getAppIdeasRef", (u, i) => fb.getAppIdeasRef(u, i)],
  ];
  for (const [name, build] of builders) {
    test(`${name} refuses "/", "" and "a/b"`, () => {
      for (const id of ["/", "", "a/b"]) assert.throws(() => build("u1", id), /not a valid record id/, `${name}(${JSON.stringify(id)})`);
    });
    test(`${name} still builds a normal id`, () => {
      const ref = build("u1", "-P9TzMHHFPan_aXjF9tZ") as { toString(): string };
      assert.ok(ref.toString().endsWith("-P9TzMHHFPan_aXjF9tZ") || ref.toString().includes("-P9TzMHHFPan_aXjF9tZ/"));
    });
  }
  test("a bad uid is refused too", () => {
    assert.throws(() => fb.getConceptsRef("/"), /not a valid record id/);
  });
});

// The real server, every real tool, talking MCP over an in-memory pipe.
describe("every tool refuses a bad id before it runs", () => {
  let client: Client;
  before(async () => {
    const { createServer } = await import("../src/server.js");
    const server = createServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "b5-test", version: "1.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
  });
  after(() => client.close());

  const deletes: Array<[string, Record<string, unknown>]> = [
    ["concept", { action: "delete", conceptId: "/" }],
    ["idea", { action: "delete", ideaId: "//" }],
    ["job", { action: "delete", jobId: "a/b" }],
    ["document", { action: "delete", docId: "/" }],
    ["knowledge_tree", { action: "delete_tree", treeId: "/" }],
    ["knowledge_tree", { action: "delete_forest", forestId: "/" }],
    ["knowledge_node", { action: "delete", nodeId: "/" }],
    ["knowledge_node", { action: "load_batch", nodeIds: ["ok", "/"] }],
    ["skill", { action: "delete", skillName: "/" }],
  ];
  for (const [tool, args] of deletes) {
    test(`${tool} ${JSON.stringify(args)} is refused`, async () => {
      const r: any = await client.callTool({ name: tool, arguments: { initiator: "claude-code", turnDelta: 0, ...args } });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /^Refused: /);
    });
  }
  test("an empty id is refused too", async () => {
    const r: any = await client.callTool({ name: "concept", arguments: { action: "delete", conceptId: "" } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^Refused: /);
  });
  test("a normal id is not refused by the guard (it goes on to the tool)", async () => {
    const r: any = await client.callTool({ name: "concept", arguments: { action: "delete", conceptId: "-P9TzMHHFPan_aXjF9tZ" } });
    // No signed-in user in this test, so the tool itself fails; the point is that the guard let it through.
    assert.doesNotMatch(JSON.stringify(r.content), /Refused: /);
  });
});
