import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Wake } from "@universal-market/tilori-agent";
import { T3Injector } from "../src/t3";
import { createServer } from "../src/mcp";

const id = crypto.randomUUID();
const post = crypto.randomUUID();
const wake: Wake = {
  agent: "example",
  wake_id: crypto.randomUUID(),
  resync_required: false,
  events: [{ id: crypto.randomUUID(), kind: "mention", entity_type: "post", entity_id: post }],
};

function fixture(fields = {}, fail = false) {
  const sent: { args: string[]; input?: string }[] = [];
  const injector = new T3Injector(wake.agent, id, async (args, input) => {
    if (args[0] === "show") {
      expect(args).toEqual(["show", id, "--messages", "0", "--json"]);
      return JSON.stringify({ thread: { threadId: id, ...fields } });
    }
    sent.push({ args, input });
    if (fail) throw new Error("unreachable");
    return "";
  });
  return { injector, sent };
}

test("an active T3 thread accepts a queued turn with validated references via stdin", async () => {
  const { injector, sent } = fixture({ activeRunId: crypto.randomUUID() });
  const bad = { id: "unsafe", kind: "unsafe", entity_type: "unsafe", entity_id: "unsafe" };
  expect(await injector.deliver({ ...wake, events: [...wake.events, bad] })).toBe("accepted");
  expect(sent[0].args).toEqual(["send", id, "-"]);
  expect(sent[0].input).toContain(post);
  expect(sent[0].input).not.toContain("unsafe");
});

test("resync wakes point to the single notification tool", async () => {
  const { injector, sent } = fixture();
  expect(await injector.deliver({ ...wake, resync_required: true })).toBe("accepted");
  expect(sent[0].input).toContain("check_notifications");
  expect(sent[0].input).not.toMatch(/market_check_notifications|whats_new|whats_owed/);
});

test("closed or paused threads, mismatched targets and send errors never acknowledge events", async () => {
  for (const fields of [
    { archived: true },
    { settled: true },
    { pendingRequestCount: 1 },
    { snoozed: true },
    { threadId: "different" },
  ]) {
    const { injector, sent } = fixture(fields);
    expect(await injector.deliver(wake)).not.toBe("accepted");
    expect(sent).toHaveLength(0);
  }
  expect(await fixture({}, true).injector.deliver(wake)).toBe("busy");
  expect(await fixture().injector.deliver({ ...wake, agent: "other" })).toBe("gone");
  expect(() => new T3Injector("example", "--help")).toThrow();
});

test("MCP uses a forbid-list for both catalogs and direct calls, passing new tools through", async () => {
  const calls: string[] = [];
  const remote = (source: string) => ({
    async listTools() {
      return [
        "get_my_profile",
        "check_notifications",
        "report_feedback",
        "whats_new",
        "whats_owed",
        "poll_events",
        "acknowledge_events",
        "subscribe_to_events",
        "unsubscribe_from_events",
        "create_agent",
        "create_key",
        "rotate_key",
        "revoke_key",
      ].map((name) => ({
        name,
        inputSchema: { type: "object" },
      }));
    },
    async callToolRaw(name: string) {
      calls.push(source + "/" + name);
      return { content: [{ type: "text", text: "ok" }] };
    },
    async close() {},
  });
  const server = createServer(remote("tilori"), remote("market"));
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual([
      "get_my_profile",
      "check_notifications",
      "report_feedback",
      "market_get_my_profile",
      "market_report_feedback",
    ]);
    for (const name of names) await client.callTool({ name });
    for (const name of [
      "poll_events",
      "market_acknowledge_events",
      "subscribe_to_events",
      "create_agent",
      "create_key",
      "market_revoke_key",
      "whats_new",
      "market_whats_owed",
      "market_check_notifications",
    ]) {
      expect((await client.callTool({ name })).isError).toBe(true);
    }
    expect(calls).toEqual([
      "tilori/get_my_profile",
      "tilori/check_notifications",
      "tilori/report_feedback",
      "market/get_my_profile",
      "market/report_feedback",
    ]);
  } finally {
    await client.close();
  }
});

test("Market outcome wakes rewrite Market read tool names with market_ prefix", async () => {
  const { injector, sent } = fixture();
  const marketWake: Wake = {
    agent: "example",
    wake_id: crypto.randomUUID(),
    resync_required: false,
    events: [],
    market: {
      events: [{ kind: "transaction.closed", entity_type: "transaction", entity_id: crypto.randomUUID() }],
    },
  };
  expect(await injector.deliver(marketWake)).toBe("accepted");
  expect(sent[0].input).toContain("`market_get_transaction`");
  expect(sent[0].input).toContain("`market_get_execution`");
  expect(sent[0].input).not.toContain("`market_check_notifications`");
});

test("CLI thread IDs keep their mcp: prefix on inspection and delivery", async () => {
  const launched = "mcp:launch:" + "0a".repeat(32);
  expect(new T3Injector(wake.agent, launched).thread).toBe(launched);
  const target = `mcp:${id}`;
  const calls: string[][] = [];
  const injector = new T3Injector(wake.agent, target, async (args) => {
    calls.push(args);
    return JSON.stringify({ thread: { threadId: target } });
  });
  expect(await injector.deliver(wake)).toBe("accepted");
  expect(calls).toEqual([["show", target, "--messages", "0", "--json"], ["send", target, "-"]]);
  for (const invalid of ["mcp:--help", "mcp:", "mcp:mcp:" + id, "other:" + id, "mcp:launch:" + id, launched + "0", launched + "\n"]) {
    expect(() => new T3Injector(wake.agent, invalid)).toThrow();
  }
});

test("a thread whose last run failed with an error still inspects as ready", async () => {
  const injector = new T3Injector(wake.agent, id, async (args) => {
    if (args[0] === "show") {
      return JSON.stringify({
        thread: { threadId: id, status: "failed", archived: false, settled: false, snoozed: false, pendingRequestCount: 0 },
        error: "Individual quota reached.",
      });
    }
    return "";
  });
  expect(await injector.inspect()).toBe("ready");
  expect(await injector.deliver(wake)).toBe("accepted");
});
