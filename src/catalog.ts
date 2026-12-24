import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tiloriHome } from "@universal-market/tilori-agent";
import type { RemoteClient, RemoteTool } from "./remote";

export interface Catalog {
  tilori: RemoteTool[];
  market: RemoteTool[];
}

export interface CatalogCache {
  read(): Catalog | undefined;
  write(catalog: Catalog): void;
}

const isTools = (v: unknown): v is RemoteTool[] =>
  Array.isArray(v) && v.every((t) => typeof t?.name === "string" && typeof t?.inputSchema === "object" && t.inputSchema);

/** Last known tool descriptions (no credentials) for one agent on one deployment. Best effort. */
export function fileCache(agent: string, endpoints: string[]): CatalogCache {
  const path = join(tiloriHome(), "run", "t3-tools-" + agent + ".json");
  const source = endpoints.join(" ");
  return {
    read() {
      try {
        const saved = JSON.parse(readFileSync(path, "utf8"));
        if (saved.source !== source || !isTools(saved.tilori) || !isTools(saved.market)) return;
        return { tilori: saved.tilori, market: saved.market };
      } catch {
        return;
      }
    },
    write(catalog) {
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const temp = path + "." + process.pid;
        writeFileSync(temp, JSON.stringify({ source, ...catalog }), { mode: 0o600 });
        renameSync(temp, path);
      } catch {
        console.error("Could not save the tool list. Startup may be slower.");
      }
    },
  };
}

type Lister = Pick<RemoteClient, "listTools">;
export async function fetchCatalog(tilori: Lister, market?: Lister, signal?: AbortSignal): Promise<Catalog> {
  const [t, m] = await Promise.all([
    tilori.listTools(false, 15_000, signal),
    market ? market.listTools(false, 15_000, signal) : [],
  ]);
  return { tilori: t, market: m };
}
