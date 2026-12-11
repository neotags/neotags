import { describe, expect, it, vi } from "vitest";
import { HttpOnyxClient, OnyxError } from "../src/integrations/onyx.js";
import { redact } from "../src/integrations/redact.js";
import { createSlackReader, type SlackWebApi } from "../src/integrations/slack.js";

describe("redact", () => {
  const cases: [string, string][] = [
    ["aws", "key AKIAIOSFODNN7EXAMPLE leaked"],
    ["slack", "token xoxb-1234567890-abcdefghijkl here"],
    ["github", "use ghp_aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0hJ3kL6 now"],
    ["jwt", "jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4 ok"],
    ["bearer", "curl -H 'Authorization: Bearer abcdef1234567890abcdef' x"],
    ["assignment", "export DB_PASSWORD=hunter2hunter2"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----"],
    ["url creds", "postgres://admin:s3cretpass@db.internal:5432/app"],
    ["random token", "key=Zx9Qm2Lp7Vb4Nc8Rd1Ts6Yw3Uh5Je0KfGa"],
  ];
  it.each(cases)("redacts %s", (_n, input) => {
    const r = redact(input);
    expect(r.count).toBeGreaterThan(0);
    expect(r.text).toContain("[REDACTED]");
  });
  it("redacts an O2 user token whole, also a cut one, and after Bearer", () => {
    // Short parts on purpose: no other rule (entropy, JWT, Bearer's 16+ characters) would catch them.
    expect(redact("sent o2ut.eyJ2Ijox.mac-1_2 to O2")).toEqual({ text: "sent [REDACTED] to O2", count: 1 });
    expect(redact("token o2ut.eyJ2Ijox").text).toBe("token [REDACTED]");
    expect(redact("Authorization: Bearer o2ut.eyJ2Ijox.bWFj").text).toBe("Authorization: Bearer [REDACTED]");
    expect(redact("no2ut.x.y stays")).toEqual({ text: "no2ut.x.y stays", count: 0 });
  });
  it("keeps names of assignments and non-secret text", () => {
    const r = redact("password=hunter2hunter2 failed for user bob");
    expect(r.text).toBe("password=[REDACTED] failed for user bob");
  });
  it("leaves commit hashes, urls and prose alone", () => {
    const t = "fixed in 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b, see https://example.com/runbooks/restart-the-api-server";
    expect(redact(t)).toEqual({ text: t, count: 0 });
  });
  it("keeps a URL's port and path; only user:pass@ or a random part is redacted", () => {
    // An O2 MCP error: the port and the path (with an org identifier) once read as one random token.
    const timeout = "MCP error -32603: Tool execution failed: Network error: Request timeout after 30 seconds while calling POST http://localhost:5080/api/7Qx2Lr9TfK4mWb8ZsN1cVdH5pYe/_search?type=logs";
    expect(redact(timeout)).toEqual({ text: timeout, count: 0 });
    const prom = "calling POST http://localhost:5080/api/default/prometheus/api/v1/query_range";
    expect(redact(prom)).toEqual({ text: prom, count: 0 });
    expect(redact("postgres://admin:s3cretpass@db.example.com:5432/app").text).toBe("postgres://admin:[REDACTED]@db.example.com:5432/app");
    expect(redact("GET https://example.com:8443/keys/Zx9Qm2Lp7Vb4Nc8Rd1Ts6Yw3Uh5Je0KfGa/meta").text).toBe("GET https://example.com:8443/keys/[REDACTED]/meta");
    // Outside a URL, a key with `/` in it is still one token.
    expect(redact("key Zx9Qm2Lp7Vb4/Nc8Rd1Ts6Yw3+Uh5Je0KfGa end").text).toBe("key [REDACTED] end");
    // Also right after a URL in a CSV row, and in a URL's query: neither is a path.
    const secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    expect(redact(`2024-01-01,http://localhost:5080/api/x,${secret}`).text).toBe("2024-01-01,http://localhost:5080/api/x,[REDACTED]");
    expect(redact(`GET https://example.com/cb?sig=${secret}&a=1`).text).toBe("GET https://example.com/cb?[REDACTED]&a=1");
  });
  it("keeps O2 alert keys (<name>/<KSUID>) and nothing else of that shape", () => {
    // `triggers` rows and alert lists name alerts by key; redacted, the model can't tell which alert fired.
    const id = "3LTw7l38sJSu8EVupPRyCBAer6m"; // a KSUID made on 2026-11-01
    for (const key of [
      `[site-a]_PostgresReplicationLag/${id}`,
      `ConfigInstanceHeartbeatStale/${id}`,
      `NodePoolCRUDLatencyBudgetFastBurn/${id}`, // long CamelCase: high entropy, still words
      `api_backend_http_5xx/${id}`,
      `Deploy-4f7b2c9d8e3a-ReplicationLag/${id}`, // a hex segment
      `遥测断流·EipTelemetryStale/${id}`,
    ]) {
      const row = `{"key":"${key}","status":"firing"}`;
      expect(redact(row), key).toEqual({ text: row, count: 0 });
    }
    // The same shape with a random name, or with a tail that isn't a KSUID from 2020 on, is still a secret.
    expect(redact(`key Zx9Qm2Lp7Vb4Nc8Rd1Ts6/${id} end`).text).toBe("key [REDACTED] end");
    expect(redact("key Zx9Qm2Lp7Vb4/Nc8Rd1Ts6Yw3Uh5Je0KfGaXYZab end").text).toBe("key [REDACTED] end");
    expect(redact("key NodePoolCRUDLatencyBudgetFastBurn/1M1LY1SZLErXkcjpu218mRiOpnk end").text).toBe("key [REDACTED] end");
    expect(redact("key Zx9Qm2Lp7Vb4/Nc8Rd1Ts6Yw3Uh5Je0KfGa end").text).toBe("key [REDACTED] end");
  });
});

describe("HttpOnyxClient", () => {
  const settings = { baseUrl: "https://onyx.test/", ingestionPath: "/api/ingestion", ccPairId: 1, apiKey: "k-secret" };
  const doc = { id: "d1", semantic_identifier: "t", sections: [{ text: "x" }], metadata: {} };

  it("upserts to {base}{path} with bearer key and cc_pair_id", async () => {
    const f = vi.fn().mockResolvedValue(new Response(JSON.stringify({ document_id: "d1", already_existed: true })));
    const r = await new HttpOnyxClient(settings, f as unknown as typeof fetch).upsert(doc);
    expect(r).toEqual({ alreadyExisted: true });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://onyx.test/api/ingestion");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer k-secret");
    expect(JSON.parse(init.body)).toEqual({ document: doc, cc_pair_id: 1 });
  });

  it("deletes by encoded id", async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    await new HttpOnyxClient(settings, f as unknown as typeof fetch).delete("neotags-slack-C1-1.2/x");
    expect(f.mock.calls[0]![0]).toBe("https://onyx.test/api/ingestion/neotags-slack-C1-1.2%2Fx");
    expect(f.mock.calls[0]![1].method).toBe("DELETE");
  });

  it("raises OnyxError with status and never echoes the key", async () => {
    const f = vi.fn().mockResolvedValue(new Response("forbidden", { status: 403 }));
    const p = new HttpOnyxClient(settings, f as unknown as typeof fetch).upsert(doc);
    await expect(p).rejects.toMatchObject({ name: "OnyxError", status: 403 });
    await expect(p).rejects.not.toThrow(/k-secret/);
    expect(OnyxError).toBeDefined();
  });

  it("wraps network failures", async () => {
    const f = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(new HttpOnyxClient(settings, f as unknown as typeof fetch).delete("x")).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("createSlackReader", () => {
  const api = (over: Partial<SlackWebApi["conversations"]> = {}): SlackWebApi => ({
    conversations: {
      replies: vi.fn().mockResolvedValueOnce({
        messages: [
          { ts: "1", user: "U1", text: "hi <@U2> see <https://x.test/a|the doc> &amp; <#C9|ops>", files: [{ name: "log.txt" }] },
          { ts: "2", subtype: "channel_join", user: "U3", text: "joined" },
        ],
        response_metadata: { next_cursor: "c2" },
      }).mockResolvedValueOnce({ messages: [{ ts: "3", bot_id: "B1", username: "alertbot", text: "firing" }] }),
      info: vi.fn().mockResolvedValue({ channel: { id: "C1", name: "ops", is_private: false } }),
      ...over,
    },
    users: {
      info: vi.fn(async ({ user }) => ({ user: { real_name: user === "U1" ? "Ann" : "Bob", profile: { display_name: "" } } })),
    },
    chat: { getPermalink: vi.fn().mockResolvedValue({ permalink: "https://slack.test/p1" }) },
  });

  it("paginates, resolves names, cleans markup and skips joins", async () => {
    const msgs = await createSlackReader(api()).thread("C1", "1");
    expect(msgs.map((m) => m.ts)).toEqual(["1", "3"]);
    expect(msgs[0]).toMatchObject({ userName: "Ann", files: ["log.txt"], bot: false });
    expect(msgs[0]!.text).toBe("hi @Bob see the doc (https://x.test/a) & #ops");
    expect(msgs[1]).toMatchObject({ userName: "alertbot", bot: true });
  });

  it("falls back to the user id when lookup fails", async () => {
    const a = api();
    a.users.info = vi.fn().mockRejectedValue(new Error("nope"));
    expect(await createSlackReader(a).userName("U9")).toBe("U9");
  });

  it("classifies channels as public, private or dm", async () => {
    const r = (c: object) => createSlackReader(api({ info: vi.fn().mockResolvedValue({ channel: c }) })).channel("C1");
    expect((await r({ id: "C1", name: "ops" })).kind).toBe("public");
    expect((await r({ id: "C2", name: "secret", is_private: true })).kind).toBe("private");
    expect((await r({ id: "D1", is_im: true })).kind).toBe("dm");
    expect((await r({ id: "G1", is_mpim: true, is_private: true })).kind).toBe("dm"); // group DM is not a private channel
    expect((await createSlackReader(api({ info: vi.fn().mockResolvedValue({}) })).channel("C1")).kind).toBe("unknown");
  });

  it("reports a channel it cannot describe as unknown rather than failing", async () => {
    const boom = (data: object) => Object.assign(new Error("An API error occurred"), { data });
    const r = (data: object) =>
      createSlackReader(api({ info: vi.fn().mockRejectedValue(boom(data)) })).channel("C9");
    // private channel without groups:read (the real production case), DM scopes, bot not a member
    expect(await r({ error: "missing_scope", needed: "groups:read" })).toMatchObject({ id: "C9", kind: "unknown" });
    expect((await r({ error: "missing_scope", needed: "im:read" })).kind).toBe("unknown");
    expect((await r({ error: "missing_scope", needed: "mpim:read" })).kind).toBe("unknown");
    expect((await r({ error: "channel_not_found" })).kind).toBe("unknown");
    // a missing channels:read is a real misconfiguration: surface it
    await expect(r({ error: "missing_scope", needed: "channels:read" })).rejects.toThrow();
    await expect(r({ error: "ratelimited" })).rejects.toThrow();
  });

  it("returns the permalink", async () => {
    expect(await createSlackReader(api()).permalink("C1", "1")).toBe("https://slack.test/p1");
  });
});

describe("extractJson", () => {
  it("handles bare JSON, fences, prose, and code fences inside string values", async () => {
    const { extractJson } = await import("../src/llm/json.js");
    const obj = { a: "run:\n```\nls\n```", b: 1 };
    expect(extractJson(JSON.stringify(obj))).toEqual(obj);
    expect(extractJson("```json\n" + JSON.stringify(obj) + "\n```")).toEqual(obj);
    expect(extractJson("Sure! Here you go: " + JSON.stringify({ x: 1 }) + " done")).toEqual({ x: 1 });
    expect(() => extractJson("no braces")).toThrow(/no JSON/);
  });
});
