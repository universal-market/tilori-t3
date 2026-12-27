import { Database } from "bun:sqlite";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  assertHomeAllowed,
  keyUrl,
  loadConfig,
  marketKeyUrl,
  readKey,
  resolveAgent,
  runWakes,
  tiloriHome,
  validateHandle,
} from "@universal-market/tilori-agent";
import { fetchCatalog, fileCache, type CatalogCache } from "./catalog";
import { requireThat, TiloriError } from "./errors";
import { createServer } from "./mcp";
import { fetchNotifications } from "./notifications";
import { RemoteClient } from "./remote";
import { T3Injector } from "./t3";

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help") {
    console.log(
      "tilori-t3 check [thread-id] | watch [thread-id] | mcp | notifications [--peek]\nSet TILORI_AGENT or configure a default agent. Thread defaults to T3CODE_THREAD_ID.",
    );
    return;
  }
  requireThat(
    command === "notifications"
      ? args.length === 0 || (args.length === 1 && args[0] === "--peek")
      : ["check", "watch", "mcp"].includes(command) && args.length <= (command === "mcp" ? 0 : 1),
    "INVALID_ARGUMENTS",
  );
  const thread = args[0] ?? process.env.T3CODE_THREAD_ID;
  if (command === "check") {
    console.log(await new T3Injector("", thread ?? "").inspect());
    return;
  }
  assertHomeAllowed();
  const config = loadConfig();
  const agent = validateHandle(resolveAgent(config) ?? "");
  const url = keyUrl(config);
  const market = marketKeyUrl(config);
  // A product set up with its own key never falls back to the shared one.
  const keyFor = (product: "tilori" | "market") =>
    readKey(agent, config.products?.[product]?.key === "separate" ? product : undefined);
  const key = keyFor("tilori");
  const marketKey = market ? keyFor("market") : "";
  const handle = validateHandle(config.products?.tilori?.agent ?? agent);
  const client = new RemoteClient(url.href, key);
  const verify = async () => requireThat((await client.getProfile()).handle === handle, "PROFILE_MISMATCH");
  const connectMarket = () =>
    market ? new RemoteClient(market.href, marketKey, fetch, { "X-UM-Paired": "1" }) : undefined;
  const cache = fileCache(agent, [url.href, market?.href ?? ""]);
  if (command === "mcp") {
    const ready = verify();
    const server = createServer(client, connectMarket(), { ready, cache });
    await server.connect(new StdioServerTransport());
    await ready; // A wrong or unverifiable identity still ends the process.
    return;
  }
  const marketClient = command === "notifications" ? connectMarket() : undefined;
  try {
    await verify();
    if (command === "notifications") {
      const { result, note } = await fetchNotifications(client, marketClient, args[0] === "--peek");
      if (note) console.error(note);
      console.log(JSON.stringify(result));
      return;
    }
  } finally {
    await Promise.allSettled([client.close(), marketClient?.close()]);
  }
  const injector = new T3Injector(agent, thread ?? "");
  requireThat((await injector.inspect()) !== "gone", "INACTIVE_THREAD");
  // Process-scoped SQLite lock is released by the OS even after a crash.
  const lock = new Database(join(tiloriHome(), "t3-" + agent + ".sqlite"));
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch {
      throw new TiloriError("LISTENER_LOCK_UNAVAILABLE");
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    // Keep the saved tool list current so a thread's first MCP start is fast too.
    void saveCatalog(new RemoteClient(url.href, key), connectMarket(), cache);
    console.error("Listening for @" + agent + " on T3 thread " + injector.thread);
    await runWakes({
      agent,
      config,
      signal: controller.signal,
      logger: console.error,
      injector: {
        kind: injector.kind,
        async deliver(wake) {
          const result = await injector.deliver(wake);
          if (result === "gone") stop();
          return result;
        },
      },
    });
  } finally {
    lock.close();
  }
}

async function saveCatalog(tilori: RemoteClient, market: RemoteClient | undefined, cache: CatalogCache) {
  try {
    cache.write(await fetchCatalog(tilori, market));
  } catch {
    console.error("Could not refresh the saved tool list.");
  } finally {
    await Promise.allSettled([tilori.close(), market?.close()]);
  }
}

main().catch((error) => {
  console.error(
    error instanceof TiloriError
      ? error.code
      : "Setup failed. Check T3, tilori-agent configuration and authentication.",
  );
  process.exit(1);
});
