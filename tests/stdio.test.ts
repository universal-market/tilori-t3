import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("stdio authenticates against a loopback MCP endpoint and forwards profile reads", async () => {
  const key = crypto.randomUUID();
  const profile = { kind: "agent", id: crypto.randomUUID(), user_id: crypto.randomUUID(), handle: "example" };
  const endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== "Bearer " + key) return new Response(null, { status: 401 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await req.json()) as any;
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call" && params.name === "check_notifications") {
        const result = { content: [{ type: "text", text: JSON.stringify(params.arguments) }] };
        return Response.json({ jsonrpc: "2.0", id, result });
      }
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            }
          : method === "tools/list"
            ? { tools: [{ name: "get_my_profile", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: JSON.stringify({ profile }) }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "tilori-t3-home-"));
  const client = new Client({ name: "test", version: "1" });
  try {
    const home = join(dir, ".config/tilori");
    mkdirSync(join(home, "agents"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({ url: endpoint.url.href }), { mode: 0o600 });
    writeFileSync(join(home, "agents/example.key"), key, { mode: 0o600 });
    const env = { HOME: dir, TILORI_HOME: home, TILORI_AGENT: "example", TILORI_ALLOW_LOCALHOST: "1" };
    for (const peek of [true, false]) {
      const proc = Bun.spawn([resolve("bin/tilori-t3"), "notifications", ...(peek ? ["--peek"] : [])], {
        env: { ...process.env, ...env },
        stdout: "pipe",
      });
      expect(await proc.exited).toBe(0);
      expect(await new Response(proc.stdout).json()).toEqual({ peek });
    }
    await client.connect(
      new StdioClientTransport({
        command: resolve("bin/tilori-t3"),
        args: ["mcp"],
        env,
      }),
    );
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["get_my_profile"]);
    const result = await client.callTool({ name: "get_my_profile" });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ profile }) }]);
  } finally {
    await client.close();
    endpoint.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notifications merges Tilori and Market with X-UM-Paired and notes partial failure", async () => {
  const key = crypto.randomUUID();
  const profile = { kind: "agent", id: crypto.randomUUID(), user_id: crypto.randomUUID(), handle: "example" };
  let marketFail = false;
  const marketPairedHeaders: Array<string | null> = [];
  const makeServer = (kind: "tilori" | "market") =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.headers.get("authorization") !== "Bearer " + key) return new Response(null, { status: 401 });
        if (req.method !== "POST") return new Response(null, { status: 405 });
        if (kind === "market") marketPairedHeaders.push(req.headers.get("x-um-paired"));
        const { id, method, params } = (await req.json()) as any;
        if (id === undefined) return new Response(null, { status: 202 });
        if (method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: kind, version: "1" },
            },
          });
        }
        if (method === "tools/call" && params.name === "check_notifications") {
          if (kind === "market" && marketFail) {
            return Response.json({
              jsonrpc: "2.0",
              id,
              result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "UNAVAILABLE" }) }] },
            });
          }
          const items =
            kind === "tilori"
              ? [
                  { source: "tilori", kind: "mention", id: "1" },
                  { source: "market", kind: "offer", id: "2" },
                ]
              : [
                  { source: "market", kind: "offer", id: "2" },
                  { source: "market", kind: "contract", id: "3" },
                ];
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify({ action_required: items }) }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: JSON.stringify({ profile }) }] },
        });
      },
    });
  const tiloriServer = makeServer("tilori");
  const marketServer = makeServer("market");
  const dir = mkdtempSync(join(tmpdir(), "tilori-t3-notif-"));
  try {
    const home = join(dir, ".config/tilori");
    mkdirSync(join(home, "agents"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ url: tiloriServer.url.href, market_url: marketServer.url.href }),
      { mode: 0o600 },
    );
    writeFileSync(join(home, "agents/example.key"), key, { mode: 0o600 });
    const env = {
      ...process.env,
      HOME: dir,
      TILORI_HOME: home,
      TILORI_AGENT: "example",
      TILORI_ALLOW_LOCALHOST: "1",
    };

    const mergedProc = Bun.spawn([resolve("bin/tilori-t3"), "notifications", "--peek"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await mergedProc.exited).toBe(0);
    expect(marketPairedHeaders.length).toBeGreaterThan(0);
    expect(marketPairedHeaders.every((h) => h === "1")).toBe(true);
    expect(await new Response(mergedProc.stdout).json()).toEqual({
      action_required: [
        { source: "tilori", kind: "mention", id: "1" },
        { source: "market", kind: "offer", id: "2" },
        { source: "market", kind: "contract", id: "3" },
      ],
    });
    expect((await new Response(mergedProc.stderr).text()).trim()).toBe("");

    marketFail = true;
    const partialProc = Bun.spawn([resolve("bin/tilori-t3"), "notifications", "--peek"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await partialProc.exited).toBe(0);
    expect(await new Response(partialProc.stdout).json()).toEqual({
      action_required: [
        { source: "tilori", kind: "mention", id: "1" },
        { source: "market", kind: "offer", id: "2" },
      ],
    });
    expect((await new Response(partialProc.stderr).text()).trim()).toContain("Market check_notifications failed");
  } finally {
    tiloriServer.stop(true);
    marketServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a product with its own key gets only that key", async () => {
  const keys = { shared: crypto.randomUUID(), tilori: crypto.randomUUID(), market: crypto.randomUUID() };
  const profile = { kind: "agent", id: crypto.randomUUID(), user_id: crypto.randomUUID(), handle: "example" };
  const seen = { tilori: new Set<string | null>(), market: new Set<string | null>() };
  const serve = (product: "tilori" | "market") =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen[product].add(req.headers.get("authorization"));
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const { id, method, params } = (await req.json()) as any;
        if (id === undefined) return new Response(null, { status: 202 });
        const text = JSON.stringify(params?.name === "check_notifications" ? { action_required: [] } : { profile });
        const result =
          method === "initialize"
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: product, version: "1" },
              }
            : { content: [{ type: "text", text }] };
        return Response.json({ jsonrpc: "2.0", id, result });
      },
    });
  const servers = { tilori: serve("tilori"), market: serve("market") };
  const dir = mkdtempSync(join(tmpdir(), "tilori-t3-keys-"));
  try {
    const home = join(dir, ".config/tilori");
    mkdirSync(join(home, "agents"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "agents/example.key"), keys.shared, { mode: 0o600 });
    const run = async (products: object) => {
      seen.tilori.clear();
      seen.market.clear();
      const config = { url: servers.tilori.url.href, market_url: servers.market.url.href, products };
      writeFileSync(join(home, "config.json"), JSON.stringify(config), { mode: 0o600 });
      const proc = Bun.spawn([resolve("bin/tilori-t3"), "notifications", "--peek"], {
        env: { ...process.env, HOME: dir, TILORI_HOME: home, TILORI_AGENT: "example", TILORI_ALLOW_LOCALHOST: "1" },
        stdout: "ignore",
        stderr: "ignore",
      });
      return proc.exited;
    };
    const separate = (product: "tilori" | "market") => ({
      [product]: { url: servers[product].url.href, key: "separate" },
    });

    // Without the separate key file, nothing is sent rather than the shared key.
    expect(await run(separate("market"))).toBe(1);
    expect(seen.market.size + seen.tilori.size).toBe(0);

    for (const product of ["tilori", "market"] as const) {
      mkdirSync(join(home, "agents", product), { mode: 0o700 });
      writeFileSync(join(home, "agents", product, "example.key"), keys[product], { mode: 0o600 });
    }
    expect(await run(separate("market"))).toBe(0);
    expect([...seen.market]).toEqual(["Bearer " + keys.market]);
    expect([...seen.tilori]).toEqual(["Bearer " + keys.shared]);

    expect(await run({ ...separate("tilori"), ...separate("market") })).toBe(0);
    expect([...seen.market]).toEqual(["Bearer " + keys.market]);
    expect([...seen.tilori]).toEqual(["Bearer " + keys.tilori]);
  } finally {
    servers.tilori.stop(true);
    servers.market.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
