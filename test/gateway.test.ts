import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { Dedupe } from "../src/gateway/dedupe.js";
import { isDmMessage } from "../src/gateway/dm.js";
import { stripMention } from "../src/gateway/mention.js";
import { pino } from "pino";
import { createSlack } from "../src/gateway/slack.js";
import { authorize } from "../src/guardrails/policy.js";

describe("stripMention", () => {
  it("removes the bot mention and leading punctuation", () => {
    expect(stripMention("<@U0BOT>, record the knowledge", "U0BOT")).toBe("record the knowledge");
  });
  it("handles labelled and mid-sentence mentions, leaves other users", () => {
    expect(stripMention("hey <@U0BOT|moose> please ask <@U2>", "U0BOT")).toBe("hey please ask <@U2>");
  });
});

describe("Dedupe", () => {
  it("flags repeats within ttl and forgets after", () => {
    let t = 0;
    const d = new Dedupe(1000, 10, () => t);
    expect(d.isDuplicate("a")).toBe(false);
    expect(d.isDuplicate("a")).toBe(true);
    t = 2000;
    expect(d.isDuplicate("a")).toBe(false);
  });
  it("evicts oldest beyond max", () => {
    const d = new Dedupe(1e9, 2);
    d.isDuplicate("a"); d.isDuplicate("b"); d.isDuplicate("c");
    expect(d.isDuplicate("a")).toBe(false);
  });
});

describe("authorize", () => {
  it("allows when lists empty, enforces when set", () => {
    expect(authorize({ allowedChannels: [], allowedUsers: [] }, "C1", "U1").ok).toBe(true);
    expect(authorize({ allowedChannels: ["C2"], allowedUsers: [] }, "C1", "U1").ok).toBe(false);
    expect(authorize({ allowedChannels: [], allowedUsers: ["U2"] }, "C1", "U1").ok).toBe(false);
  });
});

describe("loadConfig", () => {
  const env = { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y" };
  it("applies defaults without a file", () => {
    const c = loadConfig(env);
    expect(c.bot.name).toBe("neotags");
    expect(c.onyx.ingestionPath).toBe("/api/ingestion");
  });
  it("keeps private-channel recording off unless enabled", () => {
    expect(loadConfig(env).slack.allowPrivateChannels).toBe(false);
    const on = loadConfig({ ...env, NEOTAGS_CONFIG: "f" }, () => "slack:\n  allowPrivateChannels: true\n");
    expect(on.slack.allowPrivateChannels).toBe(true);
  });
  it("needs the signing secret in events-http mode and the app token in socket mode", () => {
    expect(() => loadConfig({ SLACK_BOT_TOKEN: "x" })).toThrow(/SLACK_SIGNING_SECRET/);
    const socket = { SLACK_BOT_TOKEN: "x", NEOTAGS_CONFIG: "f" };
    const read = () => "slack:\n  mode: socket\n";
    expect(() => loadConfig(socket, read)).toThrow(/SLACK_APP_TOKEN/);
    const c = loadConfig({ ...socket, SLACK_APP_TOKEN: "xapp-1" }, read);
    expect(c.secrets.slackAppToken).toBe("xapp-1");
    expect(c.secrets.slackSigningSecret).toBeUndefined();
  });
  it("reads yaml and requires secrets", () => {
    const c = loadConfig({ ...env, NEOTAGS_CONFIG: "f" }, () => "bot:\n  name: moose\n");
    expect(c.bot.name).toBe("moose");
    expect(() => loadConfig({})).toThrow(/SLACK_BOT_TOKEN/);
  });
});

describe("stripMention escaping", () => {
  it("treats the bot id literally", () => {
    expect(stripMention("<@U.BOT> hi <@UXBOT>", "U.BOT")).toBe("hi <@UXBOT>");
  });
});

describe("isDmMessage", () => {
  it("accepts a plain user DM and a file upload", () => {
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", user: "U1", text: "hi" })).toBe(true);
    expect(isDmMessage({ channel: "D1", ts: "2", channel_type: "im", subtype: "file_share", user: "U1", text: "" })).toBe(true);
  });
  it("rejects channel traffic, bot echoes, edits and subtypes without user text", () => {
    expect(isDmMessage({ channel: "C1", ts: "1", channel_type: "channel", user: "U1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", subtype: "bot_message", bot_id: "B1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", bot_id: "B1", user: "U1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "D1", ts: "1", channel_type: "im", subtype: "message_changed" })).toBe(false);
    expect(isDmMessage({ channel: "G1", ts: "1", channel_type: "group", user: "U1", text: "hi" })).toBe(false);
    expect(isDmMessage({ channel: "G1", ts: "1", channel_type: "mpim", user: "U1", text: "hi" })).toBe(false);
  });
});

describe("Dedupe.forget", () => {
  it("lets a failed event be reprocessed", () => {
    const d = new Dedupe();
    expect(d.isDuplicate("e1")).toBe(false);
    d.forget("e1");
    expect(d.isDuplicate("e1")).toBe(false);
  });
});

describe("createSlack", () => {
  const cfg = (mode: "events-http" | "socket") =>
    loadConfig(
      { SLACK_BOT_TOKEN: "x", SLACK_SIGNING_SECRET: "y", SLACK_APP_TOKEN: "xapp-1", NEOTAGS_CONFIG: "f" },
      () => `slack:\n  mode: ${mode}\n  port: 0\n`,
    );
  const build = (mode: "events-http" | "socket") =>
    createSlack(cfg(mode), pino({ level: "silent" }), () => ({}) as never);

  it("turns the socket client's own reconnect off: superviseSocket owns it", () => {
    const { app } = build("socket");
    const client = (app as unknown as { receiver: { client: { autoReconnectEnabled: boolean } } }).receiver.client;
    expect(client.autoReconnectEnabled).toBe(false);
  });

  it("builds an app in both modes", () => {
    expect(build("events-http").app).toBeDefined();
    expect(build("socket").app).toBeDefined();
  });

  it("stops safely before it was started (a signal during startup), and then never starts", async () => {
    for (const mode of ["events-http", "socket"] as const) {
      const g = build(mode);
      await g.stop();
      await g.start(() => {});
      await g.stop();
    }
  });
});

describe("createSlack app_mention in a triage channel's thread", () => {
  const cfg = loadConfig(
    { SLACK_BOT_TOKEN: "xoxb-1", SLACK_SIGNING_SECRET: "y", NEOTAGS_CONFIG: "f" },
    () => "slack:\n  port: 0\ntriage:\n  channels: [C1]\n",
  );
  /** A gateway whose router and triage hooks record what reached them; Bolt's authorize answers as the bot. */
  const gateway = (onFollowUp: () => Promise<boolean>) => {
    const routed: string[] = [];
    const triaged: string[] = [];
    const hooks = {
      onAlert: async () => {},
      onMessage: async () => {},
      onCommand: async (c: { again: boolean }) => void triaged.push(`command again=${c.again}`),
      onFollowUp: async (f: { text: string }) => (triaged.push(`follow-up ${f.text}`), onFollowUp()),
      onRate: async () => undefined,
    };
    const g = createSlack(cfg, pino({ level: "silent" }), () => ({ handle: async (t: { text: string }) => void routed.push(t.text) }) as never, new Dedupe(), () => hooks);
    (g.app as unknown as { authorize: () => Promise<unknown> }).authorize = async () => ({ botUserId: "UBOT1", botId: "B1", botToken: "xoxb-1", teamId: "T1" });
    let n = 0;
    const mention = async (text: string) => {
      const event = { type: "app_mention", user: "U7", channel: "C1", ts: `1796549900.00000${++n}`, thread_ts: "1796549775.000001", text: `<@UBOT1> ${text}` };
      await g.app.processEvent({ body: { type: "event_callback", team_id: "T1", event_id: `Ev${n}`, event }, ack: async () => {} } as never);
      await g.drain(1000);
    };
    return { routed, triaged, mention };
  };

  it("sends a triage command to triage, a taken follow-up to triage only, and the rest to the router", async () => {
    const taken = gateway(async () => true);
    await taken.mention("triage again");
    await taken.mention("why is it real?");
    expect(taken.triaged).toEqual(["command again=true", "follow-up why is it real?"]);
    expect(taken.routed).toEqual([]);

    // No triage in the thread, or the triage side failing: the mention is routed as any other.
    const left = gateway(async () => false);
    await left.mention("record this");
    const broken = gateway(async () => Promise.reject(new Error("redis down")));
    await broken.mention("record this");
    expect([left.routed, broken.routed]).toEqual([["record this"], ["record this"]]);
  });
});
