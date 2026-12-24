import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fetchCatalog, type Catalog, type CatalogCache } from "./catalog";
import { PLUGIN_VERSION } from "./errors";
import { isAllowedRemoteTool } from "@universal-market/tilori-agent";
import type { RemoteClient } from "./remote";

type Client = Pick<RemoteClient, "listTools" | "callToolRaw" | "close">;

/**
 * Clients such as Antigravity start their first turn without a server's tools when it is slow to
 * come up. So `initialize` is answered at once, and the first tools/list from the saved catalog
 * when there is one. `ready` is the identity check: it gates every tool call and every live or
 * newly saved catalog.
 */
export function createServer(
  tilori: Client,
  market?: Client,
  { ready = Promise.resolve(), cache }: { ready?: Promise<unknown>; cache?: CatalogCache } = {},
) {
  const server = new Server(
    { name: "tilori-t3", version: PLUGIN_VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );
  const marketToolMap = new Map<string, string>();
  const expose = (catalog: Catalog) => {
    marketToolMap.clear();
    return (["tilori", "market"] as const).flatMap((source) =>
      catalog[source]
        .filter((tool) => isAllowedRemoteTool(source, tool.name))
        .map((tool) => {
          if (source !== "market") return tool;
          const exposed = tool.name.startsWith("market_") ? tool.name : "market_" + tool.name;
          marketToolMap.set(exposed, tool.name);
          return { ...tool, name: exposed };
        }),
    );
  };

  let saved = cache?.read();
  let served: string | undefined;
  const live = Promise.all([fetchCatalog(tilori, market), ready]).then(([catalog]) => {
    saved = undefined;
    cache?.write(catalog);
    if (served !== undefined && served !== JSON.stringify(catalog)) return server.sendToolListChanged();
  });
  // A failed first fetch is retried on tools/list. The caller handles a failed identity check.
  const settled = live.catch(() => {});
  ready.catch(() => {});

  server.setRequestHandler(ListToolsRequestSchema, async (_, { signal }) => {
    if (saved) {
      served = JSON.stringify(saved);
      return { tools: expose(saved) };
    }
    await ready;
    await settled;
    return { tools: expose(await fetchCatalog(tilori, market, signal)) };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    await ready;
    const mappedMarket = marketToolMap.get(params.name);
    const isMarket = mappedMarket !== undefined || params.name.startsWith("market_");
    const name = mappedMarket ?? (isMarket ? params.name.slice(7) : params.name);
    const client = isMarket ? market : tilori;
    if (!client || !isAllowedRemoteTool(isMarket ? "market" : "tilori", name)) {
      return { isError: true, content: [{ type: "text", text: "Tool unavailable." }] };
    }
    return client.callToolRaw(name, params.arguments, 60_000, false, signal);
  });
  server.onclose = () => {
    void Promise.allSettled([tilori.close(), market?.close()]);
  };
  return server;
}
