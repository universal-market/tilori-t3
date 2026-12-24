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
