// Tests for the connector's OAuth sign-in (security finding A8, 2026-12-18 review).
// Runs the real router against an in-memory store: no Firebase, no network.
//   npm test
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { createOAuthRouter } from "../src/auth/oauth.js";
import {
  isAllowedRedirectUri,
  scriptJson,
  createRegistrationLimiter,
} from "../src/auth/redirect-policy.js";

const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const EVIL_CB = "https://evil.example/steal";

// ─── In-memory stand-in for store.ts ───────────────────────────
function makeFakeStore() {
  const clients = new Map<string, any>();
  const secrets = new Map<string, string>();
  const codes = new Map<string, any>();
  const refresh = new Map<string, { uid: string; clientId: string; tokenHash: string }>();
  let n = 0;
  const store = {
    clients,
    codes,
    async registerClient(r: any) {
      const client_id = `client-${++n}`;
      const client_secret = `secret-${n}`;
      const stored = {
        client_id,
        client_secret_hash: "x",
        client_name: r.client_name || "Unknown Client",
        redirect_uris: r.redirect_uris || [],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: r.token_endpoint_auth_method || "client_secret_post",
        created_at: Date.now(),
        last_used_at: Date.now(),
      };
      clients.set(client_id, stored);
      secrets.set(client_id, client_secret);
      return { ...stored, client_secret };
    },
    async getClient(id: string) {
      return clients.get(id);
    },
    async validateClientSecret(id: string, secret: string) {
      return secrets.get(id) === secret;
    },
    createAuthCode(clientId: string, redirectUri: string, uid: string, cc?: string, ccm?: string) {
      const code = `code-${++n}`;
      codes.set(code, { code, client_id: clientId, redirect_uri: redirectUri, firebase_uid: uid, code_challenge: cc, code_challenge_method: ccm, expires_at: Date.now() + 600000 });
      return code;
    },
    consumeAuthCode(code: string) {
      const c = codes.get(code);
      codes.delete(code);
      return c;
    },
    async createAccessToken() {
      return { access_token: `at-${++n}`, token_type: "Bearer", expires_in: 3600 };
    },
    async createRefreshToken(clientId: string, uid: string) {
      const t = `rt-${++n}`;
      refresh.set(t, { uid, clientId, tokenHash: t });
      return { refresh_token: t };
    },
    async validateRefreshToken(t: string) {
      return refresh.get(t);
    },
    async rotateRefreshToken(_h: string, uid: string, clientId: string) {
      const t = `rt-${++n}`;
      refresh.set(t, { uid, clientId, tokenHash: t });
      return { refresh_token: t };
    },
    async validateApiKey(key: string) {
      return key === "cc_good_key" ? { uid: "david" } : undefined;
    },
    async verifyIdToken(t: string) {
      if (t !== "good-id-token") throw new Error("bad token");
      return { uid: "david" };
    },
  };
  return store;
}

let base = "";
let store: ReturnType<typeof makeFakeStore>;
let server: ReturnType<express.Express["listen"]>;
let registrationsAllowed = true;

before(async () => {
  store = makeFakeStore();
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(
    createOAuthRouter("http://test.local", {
      ...(store as any),
      allowRegistration: () => registrationsAllowed,
      extraRedirectUris: [],
    })
  );
  await new Promise<void>((r) => {
    server = app.listen(0, "127.0.0.1", () => r());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, json, text, location: res.headers.get("location") };
}
async function get(path: string, query: Record<string, string>) {
  const res = await fetch(base + path + "?" + new URLSearchParams(query), { redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("location") };
}

async function registerClaude(extra: Record<string, unknown> = {}) {
  const r = await post("/register", { client_name: "Claude", redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: "client_secret_post", ...extra });
  assert.equal(r.status, 201, r.text);
  return r.json as { client_id: string; client_secret: string };
}

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
};

/** The claude.ai flow up to the code, through the API-key path. */
async function getCode(c: { client_id: string }, opts: { redirect_uri?: string } = {}) {
  const p = pkce();
  const r = await post("/authorize/api-key", {
    client_id: c.client_id,
    redirect_uri: opts.redirect_uri ?? CLAUDE_CB,
    state: "st",
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    api_key: "cc_good_key",
  });
  assert.equal(r.status, 200, r.text);
  const url = new URL(r.json.redirect);
  return { code: url.searchParams.get("code")!, verifier: p.verifier, url };
}

// ─── Policy unit checks ────────────────────────────────────────
describe("redirect policy", () => {
  test("allows claude.ai's callback and loopback, refuses everything else", () => {
    assert.ok(isAllowedRedirectUri(CLAUDE_CB, []));
    assert.ok(isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback", []));
    assert.ok(isAllowedRedirectUri("http://localhost:33418/callback", []));
    assert.ok(isAllowedRedirectUri("http://127.0.0.1:9000/cb", []));
    for (const bad of [
      EVIL_CB,
      "https://claude.ai/api/mcp/auth_callback/extra",
      "https://claude.ai/api/mcp/auth_callback?x=1",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback",
      "http://localhost.evil.example/cb",
      "http://user@localhost/cb",
      "http://localhost/cb#frag",
      "javascript:alert(1)",
      "",
      undefined,
      ["https://claude.ai/api/mcp/auth_callback"],
    ]) {
      assert.equal(isAllowedRedirectUri(bad as any, []), false, String(bad));
    }
  });
  test("extra addresses come only from the server's own setting", () => {
    assert.ok(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect", ["https://chatgpt.com/connector_platform_oauth_redirect"]));
  });
  test("scriptJson cannot close the script block", () => {
    const out = scriptJson({ s: '"</script><script>alert(1)</script>\u2028' });
    assert.ok(!out.includes("</script>"));
    assert.ok(!out.includes("<"));
    assert.deepEqual(JSON.parse(out), { s: '"</script><script>alert(1)</script>\u2028' });
  });
  test("registration limiter caps a burst and recovers after the window", () => {
    const allow = createRegistrationLimiter(2, 1000);
    assert.ok(allow(0));
    assert.ok(allow(1));
    assert.equal(allow(2), false);
    assert.ok(allow(1500));
  });
});

// ─── Registration ──────────────────────────────────────────────
describe("POST /register", () => {
  test("refuses an outside redirect address", async () => {
    const r = await post("/register", { redirect_uris: [EVIL_CB] });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "invalid_redirect_uri");
  });
  test("refuses a list that mixes claude.ai with an outside address", async () => {
    const r = await post("/register", { redirect_uris: [CLAUDE_CB, EVIL_CB] });
    assert.equal(r.status, 400);
  });
  test("refuses no redirect addresses", async () => {
    assert.equal((await post("/register", {})).status, 400);
    assert.equal((await post("/register", { redirect_uris: [] })).status, 400);
  });
  test("refuses an unknown token auth method", async () => {
    const r = await post("/register", { redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: "private_key_jwt" });
    assert.equal(r.status, 400);
  });
  test("refuses once the registration limit is reached", async () => {
    registrationsAllowed = false;
    try {
      const r = await post("/register", { redirect_uris: [CLAUDE_CB] });
      assert.equal(r.status, 429);
    } finally {
      registrationsAllowed = true;
    }
  });
  test("accepts claude.ai's own registration, as measured in production", async () => {
    const c = await registerClaude();
    assert.ok(c.client_id && c.client_secret);
  });
  test("accepts a loopback address (Claude Code)", async () => {
    const r = await post("/register", { redirect_uris: ["http://localhost:33418/callback"], token_endpoint_auth_method: "none" });
    assert.equal(r.status, 201);
  });
});

// ─── Authorize ─────────────────────────────────────────────────
describe("authorize", () => {
  test("GET refuses an unknown client and redirects nowhere", async () => {
    const r = await get("/authorize", { response_type: "code", client_id: "nope", redirect_uri: CLAUDE_CB });
    assert.equal(r.status, 400);
    assert.equal(r.location, null);
  });
  test("GET refuses an address the client did not register", async () => {
    const c = await registerClaude();
    const r = await get("/authorize", { response_type: "code", client_id: c.client_id, redirect_uri: "https://claude.com/api/mcp/auth_callback" });
    assert.equal(r.status, 400);
    assert.equal(r.location, null);
  });
  test("GET refuses an outside address even on a client that registered it before this fix", async () => {
    store.clients.set("legacy", { client_id: "legacy", client_name: "old", redirect_uris: [EVIL_CB], token_endpoint_auth_method: "client_secret_post" });
    const r = await get("/authorize", { response_type: "code", client_id: "legacy", redirect_uri: EVIL_CB });
    assert.equal(r.status, 400);
  });
  test("POST /authorize/api-key with a valid key still refuses an outside address, and issues no code", async () => {
    const c = await registerClaude();
    const before = store.codes.size;
    const r = await post("/authorize/api-key", { client_id: c.client_id, redirect_uri: EVIL_CB, api_key: "cc_good_key" });
    assert.equal(r.status, 400);
    assert.equal(r.json?.redirect, undefined);
    assert.equal(store.codes.size, before);
  });
  test("POST /authorize/verify with a valid Google sign-in still refuses an outside address", async () => {
    const c = await registerClaude();
    const r = await post("/authorize/verify", { client_id: c.client_id, redirect_uri: EVIL_CB, id_token: "good-id-token" });
    assert.equal(r.status, 400);
    assert.equal(r.json?.redirect, undefined);
  });
  test("POST refuses an unknown client", async () => {
    const r = await post("/authorize/api-key", { client_id: "nope", redirect_uri: CLAUDE_CB, api_key: "cc_good_key" });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "invalid_client");
  });
  test("a public client must use PKCE", async () => {
    const r = await post("/register", { redirect_uris: ["http://localhost:5000/cb"], token_endpoint_auth_method: "none" });
    const id = r.json.client_id;
    const g = await get("/authorize", { response_type: "code", client_id: id, redirect_uri: "http://localhost:5000/cb" });
    assert.equal(g.status, 400);
    const p = await post("/authorize/api-key", { client_id: id, redirect_uri: "http://localhost:5000/cb", api_key: "cc_good_key" });
    assert.equal(p.status, 400);
  });
  test("GET page writes request values into the script safely and names the return address", async () => {
    const c = await registerClaude();
    const nasty = '"</script><script>alert(1)</script>';
    const r = await get("/authorize", {
      response_type: "code",
      client_id: c.client_id,
      redirect_uri: CLAUDE_CB,
      state: nasty,
      code_challenge: nasty,
      code_challenge_method: "S256",
    });
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes("<script>alert(1)"), "raw script tag reached the page");
    const m = r.text.match(/const params = (\{.*?\});/s);
    assert.ok(m, "params block present");
    const params = JSON.parse(m![1]);
    assert.equal(params.state, nasty);
    assert.equal(params.redirect_uri, CLAUDE_CB);
    assert.ok(r.text.includes("<strong>claude.ai</strong>"));
  });
  test("claude.ai's flow gets a code on its own callback", async () => {
    const c = await registerClaude();
    const { url } = await getCode(c);
    assert.equal(url.origin + url.pathname, CLAUDE_CB);
    assert.equal(url.searchParams.get("state"), "st");
  });
});

// ─── Token ─────────────────────────────────────────────────────
describe("POST /token", () => {
  test("claude.ai's flow works end to end (client_secret_post + PKCE S256)", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.access_token && r.json.refresh_token);
  });
  test("client_secret_basic works too", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const basic = Buffer.from(`${c.client_id}:${c.client_secret}`).toString("base64");
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, code_verifier: verifier }, { authorization: `Basic ${basic}` });
    assert.equal(r.status, 200, r.text);
  });
  test("refuses with no client_id", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, code_verifier: verifier });
    assert.equal(r.status, 401);
  });
  test("refuses another client's code, even with that other client's correct secret", async () => {
    const victim = await registerClaude();
    const attacker = await registerClaude();
    const { code, verifier } = await getCode(victim);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: attacker.client_id, client_secret: attacker.client_secret, code_verifier: verifier });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "invalid_grant");
  });
  test("refuses with no client_secret", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, code_verifier: verifier });
    assert.equal(r.status, 401);
  });
  test("refuses a wrong client_secret", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, client_secret: "wrong", code_verifier: verifier });
    assert.equal(r.status, 401);
  });
  test("refuses with no redirect_uri", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier });
    assert.equal(r.status, 400);
    assert.equal(r.json.error_description, "redirect_uri mismatch");
  });
  test("refuses a different redirect_uri", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: "https://claude.com/api/mcp/auth_callback", client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier });
    assert.equal(r.status, 400);
  });
  test("a code is spent by a failed attempt and cannot be retried", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, client_secret: "wrong", code_verifier: verifier });
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "invalid_grant");
  });
  test("refuses a wrong PKCE verifier", async () => {
    const c = await registerClaude();
    const { code } = await getCode(c);
    const r = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, client_secret: c.client_secret, code_verifier: "wrong" });
    assert.equal(r.status, 400);
  });
  test("refresh is unchanged: an existing sign-in keeps refreshing", async () => {
    const c = await registerClaude();
    const { code, verifier } = await getCode(c);
    const t = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLAUDE_CB, client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier });
    const r = await post("/token", { grant_type: "refresh_token", refresh_token: t.json.refresh_token, client_id: c.client_id, client_secret: c.client_secret });
    assert.equal(r.status, 200, r.text);
  });
});
