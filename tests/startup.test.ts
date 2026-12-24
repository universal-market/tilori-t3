import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Catalog, CatalogCache } from "../src/catalog";
import { createServer } from "../src/mcp";

function fixture(ready: Promise<unknown>, failFirstList = false, saved?: string[]) {
  const calls: string[] = [];
  let lists = 0;
  const remote = {
    async listTools() {
      calls.push("list");
      if (failFirstList && ++lists === 1) throw new Error("offline");
      return [{ name: "get_my_profile", inputSchema: { type: "object" } }];
    },
    async callToolRaw(name: string) {
      calls.push(name);
      return { content: [{ type: "text", text: "ok" }] };
    },
    async close() {},
  };
  const written: Catalog[] = [];
  const cache: CatalogCache = {
    read: () => saved && { tilori: saved.map((name) => ({ name, inputSchema: { type: "object" } })), market: [] },
    write: (catalog) => void written.push(catalog),
  };
  const server = createServer(remote, undefined, { ready, cache });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  return { calls, client, written, connect: () => Promise.all([server.connect(a), client.connect(b)]) };
}

test("initialize is answered before verification, but tools wait for it", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const { calls, client, connect } = fixture(promise);
  await connect();
  expect(calls).toEqual(["list"]); // prefetched while verification is pending
  let listed = false;
  const list = client.listTools().then((r) => ((listed = true), r));
  const call = client.callTool({ name: "get_my_profile" });
  await Bun.sleep(20);
  expect(listed).toBe(false);
  expect(calls).not.toContain("get_my_profile");
  resolve();
  expect((await list).tools.map((t) => t.name)).toEqual(["get_my_profile"]);
  expect((await call).content).toEqual([{ type: "text", text: "ok" }]);
  await client.close();
});

test("a failed identity check never exposes or calls a tool", async () => {
  const { calls, client, connect } = fixture(Promise.reject(new Error("PROFILE_MISMATCH")));
  await connect();
  await expect(client.listTools()).rejects.toThrow("PROFILE_MISMATCH");
  await expect(client.callTool({ name: "get_my_profile" })).rejects.toThrow("PROFILE_MISMATCH");
  expect(calls).toEqual(["list"]);
  await client.close();
});

test("tools/list retries after a failed prefetch", async () => {
  const { client, connect } = fixture(Promise.resolve(), true);
  await connect();
  expect((await client.listTools()).tools).toHaveLength(1);
  await client.close();
});

test("a saved catalog is listed at once, but calls still wait for verification", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const { calls, client, written, connect } = fixture(promise, false, ["old_tool", "create_key"]);
  const changed = Promise.withResolvers<void>();
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed.resolve());
  await connect();
  // Blocked tools stay blocked even if the saved file names them.
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["old_tool"]);
  const call = client.callTool({ name: "get_my_profile" });
  await Bun.sleep(20);
  expect(calls).toEqual(["list"]);
  expect(written).toEqual([]);
  resolve();
  await Promise.all([call, changed.promise]);
  expect(written).toHaveLength(1);
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["get_my_profile"]);
  await client.close();
});

test("a failed identity check never saves a catalog", async () => {
  const { client, written, connect } = fixture(Promise.reject(new Error("PROFILE_MISMATCH")), false, ["old_tool"]);
  await connect();
  await expect(client.callTool({ name: "old_tool" })).rejects.toThrow("PROFILE_MISMATCH");
  await Bun.sleep(5);
  expect(written).toEqual([]);
  await client.close();
});
