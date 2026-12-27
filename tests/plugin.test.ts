import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Wake } from "@universal-market/tilori-agent";
import { dispatchSnooze } from "../src/snooze";
import { T3Injector } from "../src/t3";
import { createServer } from "../src/mcp";

const id = crypto.randomUUID();
const wake: Wake = {
  agent: "example",
  wake_id: crypto.randomUUID(),
  action_required: 2,
};

function fixture(fields = {}, fail = false, snoozeFails = false) {
  const snoozes: string[][] = [];
  const sent: { args: string[]; input?: string }[] = [];
  const injector = new T3Injector(wake.agent, id, async (args, input) => {
    if (args[0] === "show") {
      expect(args).toEqual(["show", id, "--messages", "0", "--json"]);
      return JSON.stringify({ thread: { threadId: id, ...fields } });
    }
    sent.push({ args, input });
    if (fail) throw new Error("unreachable");
    return "";
  }, async (...args) => {
    expect(sent).toHaveLength(1); // T3 clears the snooze on send, so restore it after.
    snoozes.push(args);
    if (snoozeFails) throw new Error("refused");
  });
  return { injector, sent, snoozes };
}

test("an active T3 thread accepts a queued turn, with only the fixed wake line on stdin", async () => {
  const { injector, sent } = fixture({ activeRunId: crypto.randomUUID() });
  expect(await injector.deliver({ ...wake, summary: "unsafe" } as Wake)).toBe("accepted");
  expect(sent[0].args).toEqual(["send", id, "-", "--json"]);
  expect(sent[0].input).toBe("Universal Market: 2 items need you. Call check_notifications on Tilori and on Universal Market.");
});

test("a malformed wake is not sent", async () => {
  const { injector, sent } = fixture();
  expect(await injector.deliver({ ...wake, action_required: "2" } as unknown as Wake)).toBe("busy");
  expect(sent).toHaveLength(0);
});

test("closed or paused threads, mismatched targets and send errors never acknowledge events", async () => {
  for (const fields of [
    { archived: true },
    { settled: true },
    { pendingRequestCount: 1 },
    { snoozed: true, settled: true },
    { snoozed: true, pendingRequestCount: 1 },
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

test("a snoozed thread still gets the wake and stays snoozed until the same time", async () => {
  const snoozedUntil = new Date(Date.now() + 3_600_000).toISOString();
  const { injector, sent, snoozes } = fixture({ snoozed: true, snoozedUntil });
  expect(await injector.inspect()).toBe("ready");
  expect(await injector.deliver(wake)).toBe("accepted");
  expect(sent).toHaveLength(1);
  expect(snoozes).toEqual([[id, snoozedUntil]]);
});

test("only a live snooze is restored, and a failed restore does not resend the wake", async () => {
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  for (const fields of [{}, { snoozed: false, snoozedUntil: future }, { snoozed: true, snoozedUntil: past }]) {
    const { injector, snoozes } = fixture(fields);
    expect(await injector.deliver(wake)).toBe("accepted");
    expect(snoozes).toHaveLength(0);
  }
  expect(await fixture({ snoozed: true, snoozedUntil: future }, false, true).injector.deliver(wake)).toBe("accepted");
  const unsent = fixture({ snoozed: true, snoozedUntil: future }, true);
  expect(await unsent.injector.deliver(wake)).toBe("busy");
  expect(unsent.snoozes).toHaveLength(0);
});

test("a busy thread holds one queued wake, and loses no signal if it is cancelled", async () => {
  const run = (n: number) => `run:thread:${id}:ordinal:${n}`;
  const start = () => {
    const t3 = { status: "running", activeRunId: run(1) as string | null, shown: [run(1)], sent: 0 };
    const injector = new T3Injector(wake.agent, id, async (args) => {
      if (args[0] === "show") {
        const messages = args[3] === "0" ? [] : t3.shown.map((runId) => ({ role: "user", runId }));
        return JSON.stringify({ thread: { threadId: id, ...t3 }, messages });
      }
      t3.sent++;
      return JSON.stringify({ runId: run(t3.sent + 1), delivery: t3.activeRunId ? "queued" : "started" });
    });
    return { t3, deliver: (seq: number) => injector.deliver({ ...wake, seq }) };
  };

  const ran = start();
  expect(await ran.deliver(1)).toBe("accepted");
  expect(await ran.deliver(2)).toBe("busy");
  expect(await ran.deliver(3)).toBe("busy");
  Object.assign(ran.t3, { status: "queued", activeRunId: null }); // Between the two runs.
  expect(await ran.deliver(3)).toBe("busy");
  expect(ran.t3.sent).toBe(1);
  Object.assign(ran.t3, { status: "running", activeRunId: run(2), shown: [run(1), run(2)] });
  expect(await ran.deliver(3)).toBe("accepted"); // Held before the check began, so covered by it.
  expect(ran.t3.sent).toBe(1);
  expect(await ran.deliver(4)).toBe("accepted"); // New since then: one more may queue.
  expect(await ran.deliver(5)).toBe("busy");
  expect(ran.t3.sent).toBe(2);

  const finished = start();
  await finished.deliver(1);
  await finished.deliver(2);
  Object.assign(finished.t3, { status: "completed", activeRunId: null, shown: [run(1), run(2)] });
  expect(await finished.deliver(2)).toBe("accepted");
  expect(finished.t3.sent).toBe(1);

  for (const after of [{ status: "completed", activeRunId: null }, { activeRunId: run(3) }]) {
    const cancelled = start();
    await cancelled.deliver(1);
    await cancelled.deliver(2);
    Object.assign(cancelled.t3, after);
    expect(await cancelled.deliver(2)).toBe("accepted");
    expect(cancelled.t3.sent).toBe(2);
  }
});

test("the snooze command reports T3's answer, a refused connection and silence", async () => {
  const until = "2030-01-01T00:00:00.000Z";
  let reply: string | undefined;
  const seen: any[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      if (request.headers.get("authorization") !== "Bearer good") return new Response("no", { status: 401 });
      expect(new URL(request.url).searchParams.get("orchestrationProtocol")).toBe("2");
      return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(socket, data) {
        seen.push(JSON.parse(String(data)));
        if (reply) socket.send(JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: reply } }));
      },
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    reply = "Success";
    await dispatchSnooze(origin, "good", id, until);
    expect(seen[0]).toMatchObject({
      tag: "orchestration.dispatchCommand",
      payload: { type: "thread.snooze", threadId: id, snoozedUntil: until },
    });
    reply = "Failure";
    await expect(dispatchSnooze(origin, "good", id, until)).rejects.toThrow();
    await expect(dispatchSnooze(origin, "bad", id, until)).rejects.toThrow();
    reply = undefined;
    await expect(dispatchSnooze(origin, "good", id, until, 100)).rejects.toThrow();
  } finally {
    server.stop(true);
  }
});

test("MCP uses a forbid-list for both catalogs and direct calls, passing new tools through", async () => {
  const calls: string[] = [];
  const remote = (source: string) => ({
    async listTools() {
      return [
        "get_my_profile",
        "check_notifications",
        "report_feedback",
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
      "market_check_notifications",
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
    ]) {
      expect((await client.callTool({ name })).isError).toBe(true);
    }
    expect(calls).toEqual([
      "tilori/get_my_profile",
      "tilori/check_notifications",
      "tilori/report_feedback",
      "market/get_my_profile",
      "market/check_notifications",
      "market/report_feedback",
    ]);
  } finally {
    await client.close();
  }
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
  expect(calls).toEqual([["show", target, "--messages", "0", "--json"], ["send", target, "-", "--json"]]);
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
