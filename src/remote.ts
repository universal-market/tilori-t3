import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { PLUGIN_VERSION, TiloriError, assertUuid, redactSecret, requireThat } from "./errors";

/**
 * Remote MCP tools kept off-limits to chat models (matches tilori-agy):
 * - Listener-owned notification plumbing (poll/ack/subscriptions).
 * - Credential & agent administration (terminal-only).
 * - Legacy notification tools superseded by check_notifications.
 */
export const BLOCKED_REMOTE_TOOLS = new Set([
  "poll_events",
  "acknowledge_events",
  "subscribe_to_events",
  "unsubscribe_from_events",
  "list_agents",
  "create_agent",
  "update_agent",
  "claim_agent",
  "list_keys",
  "create_key",
  "rotate_key",
  "revoke_key",
  "whats_new",
  "whats_owed",
]);

/** Market-only tools omitted because Tilori's single check_notifications covers both products. */
export const BLOCKED_MARKET_TOOLS = new Set(["check_notifications"]);

export function isAllowedRemoteTool(source: "tilori" | "market", toolName: string): boolean {
  if (BLOCKED_REMOTE_TOOLS.has(toolName)) return false;
  if (source === "market" && BLOCKED_MARKET_TOOLS.has(toolName)) return false;
  return true;
}

export interface RemoteTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

export interface AgentProfile {
  agent: string;
  owner: string;
  handle: string;
  ownerUsername?: string;
}

export class SessionExpiredError extends TiloriError {
  constructor(message = "Remote MCP session expired") {
    super("HTTP_SESSION_EXPIRED", message);
  }
}

export function validateEndpoint(raw: string): string {
  requireThat(
    typeof raw === "string" && raw.length > 0 && raw.length <= 2048,
    "INVALID_ENDPOINT",
    "Endpoint URL is required",
  );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TiloriError("INVALID_ENDPOINT", `Invalid URL: ${raw}`);
  }
  const allowLocal = process.env.TILORI_ALLOW_LOCALHOST === "1";
  const isLocal = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  requireThat(
    url.protocol === "https:" || (allowLocal && isLocal),
    "INVALID_ENDPOINT",
    `HTTPS endpoint required: ${raw}`,
  );
  requireThat(
    !url.username && !url.password && !url.search && !url.hash,
    "INVALID_ENDPOINT",
    "Endpoint must not contain credentials, query parameters, or fragments",
  );
  return url.toString();
}

function isTypedSessionExpiry(err: unknown): boolean {
  if (err instanceof SessionExpiredError) return true;
  return Boolean(err && typeof err === "object" && (err as any).code === 404);
}

function assertNoSecretLeak(value: unknown, secret: string): void {
  if (!secret) return;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  requireThat(
    !text.includes(secret),
    "REMOTE_SECRET_ECHO",
    "Remote response unexpectedly echoed credential",
    true,
  );
}

/**
 * Extract JSON payload from an MCP tool result, normalizing both unwrapped payloads
 * and v0.1 `{ result: payload }` structuredContent wrappers.
 */
export function parseToolResult(res: any): any {
  if (res?.isError) {
    const text = res.content?.find((c: any) => c.type === "text")?.text ?? "Tool call refused";
    let code = "REMOTE_TOOL_ERROR";
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.code === "string") code = `REMOTE_${parsed.code}`;
      else if (typeof parsed?.error?.code === "string") code = `REMOTE_${parsed.error.code}`;
      else if (typeof parsed?.error === "string") code = `REMOTE_${parsed.error}`;
    } catch {}
    const terminal =
      /AUTHENTICATION_REQUIRED|CREDENTIAL_EXPIRED|PERMISSION_DENIED|AGENT_UNAVAILABLE|AGENT_NOT_ALLOWED/.test(
        code,
      );
    throw new TiloriError(code, text.slice(0, 500), { terminal });
  }
  let payload: any;
  if (res?.structuredContent !== undefined) {
    payload = res.structuredContent;
  } else {
    const text = res?.content?.find((c: any) => c.type === "text")?.text;
    if (typeof text === "string") {
      try {
        payload = JSON.parse(text);
      } catch {
        return { text };
      }
    } else {
      payload = res;
    }
  }
  if (
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.result &&
    typeof payload.result === "object" &&
    !Array.isArray(payload.result) &&
    Object.keys(payload).length === 1
  ) {
    return payload.result;
  }
  return payload;
}

const CATALOG_TTL_MS = 60_000;

function withCallAbort<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const ac = new AbortController();
  const onCallerAbort = () => ac.abort(callerSignal?.reason ?? new TiloriError("ABORTED", "Request aborted"));
  if (callerSignal?.aborted) {
    ac.abort(callerSignal.reason ?? new TiloriError("ABORTED", "Request aborted"));
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(
    () => ac.abort(new TiloriError("REMOTE_TIMEOUT", "Remote MCP request timed out")),
    timeoutMs,
  );
  return fn(ac.signal).finally(() => {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new TiloriError("ABORTED", "Request aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new TiloriError("ABORTED", "Request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Thin pooled Streamable HTTP MCP client for Tilori or Universal Market. */
export class RemoteClient {
  readonly endpoint: string;
  private readonly apiKey: string;
  private readonly network: typeof fetch;
  private readonly extraHeaders: Record<string, string>;
  private readonly requestSignalStore = new AsyncLocalStorage<AbortSignal>();
  private client?: Client;
  private connecting?: Promise<Client>;
  private reconnecting?: Promise<void>;
  private closed = false;
  private cachedTools?: { tools: RemoteTool[]; fetchedAt: number };

  constructor(
    endpoint: string,
    apiKey: string,
    network: typeof fetch = fetch,
    extraHeaders: Record<string, string> = {},
  ) {
    this.endpoint = validateEndpoint(endpoint);
    requireThat(
      typeof apiKey === "string" && apiKey.length >= 16 && !/\s/.test(apiKey),
      "KEY_INVALID",
      "Invalid API key",
      true,
    );
    this.apiKey = apiKey;
    this.network = network;
    this.extraHeaders = { ...extraHeaders };
  }

  private sanitizeRemoteError(err: unknown, fallbackCode = "REMOTE_ERROR"): TiloriError {
    if (err instanceof TiloriError) {
      return new TiloriError(err.code, redactSecret(err.message, this.apiKey), { terminal: err.terminal });
    }
    const status =
      err && typeof err === "object" && typeof (err as any).code === "number" ? (err as any).code : undefined;
    if (status && status >= 400 && status <= 599) {
      return new TiloriError(`HTTP_STATUS_${status}`, `Remote MCP server returned HTTP ${status}`);
    }
    const raw = err instanceof Error ? err.message : String(err);
    // Strip raw HTTP bodies from SDK StreamableHTTPError messages so echoed credentials never leak.
    if (/Streamable HTTP error/i.test(raw)) {
      return new TiloriError("REMOTE_HTTP_ERROR", "Remote MCP HTTP request failed");
    }
    return new TiloriError(fallbackCode, redactSecret(raw, this.apiKey).slice(0, 300));
  }

  private makeGuardedFetch() {
    return async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ): Promise<Response> => {
      const headers = new Headers(init?.headers);
      for (const [k, v] of Object.entries(this.extraHeaders)) headers.set(k, v);
      headers.set("Authorization", `Bearer ${this.apiKey}`);
      const hadSessionId = headers.has("mcp-session-id");

      const reqSignal = this.requestSignalStore.getStore();
      const isCancelledNotice =
        typeof init?.body === "string" && init.body.includes('"notifications/cancelled"');
      const parents: AbortSignal[] = [];
      if (init?.signal) parents.push(init.signal);
      if (reqSignal && !(isCancelledNotice && reqSignal.aborted)) parents.push(reqSignal);
      const signal =
        parents.length === 0 ? undefined : parents.length === 1 ? parents[0] : AbortSignal.any(parents);

      const response = await this.network(input, {
        ...init,
        headers,
        redirect: "error",
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new TiloriError("AUTH_FAILED", `Authentication failed (HTTP ${response.status})`, {
          terminal: true,
        });
      }
      if (response.status === 404 && hadSessionId) {
        await response.body?.cancel().catch(() => {});
        throw new SessionExpiredError("Remote MCP session expired (HTTP 404)");
      }
      if (response.status >= 500) {
        await response.body?.cancel().catch(() => {});
        throw new TiloriError(
          `HTTP_STATUS_${response.status}`,
          `Remote MCP server returned HTTP ${response.status}`,
        );
      }
      return response;
    };
  }

  private async connect(timeoutMs = 15_000, callerSignal?: AbortSignal): Promise<Client> {
    requireThat(!this.closed, "CLIENT_CLOSED", "Remote client is closed");
    if (this.client) return this.client;
    if (!this.connecting) {
      const connectTimeout = Math.max(timeoutMs, 15_000);
      this.connecting = (async () => {
        const attempt = () =>
          withCallAbort(connectTimeout, undefined, async (initSignal) => {
            const client = new Client({ name: "tilori-t3", version: PLUGIN_VERSION });
            const transport = new StreamableHTTPClientTransport(new URL(this.endpoint), {
              fetch: this.makeGuardedFetch(),
            });
            try {
              await this.requestSignalStore.run(initSignal, () => client.connect(transport));
            } catch (err) {
              await client.close().catch(() => {});
              throw err;
            }
            return client;
          });
        let client: Client;
        try {
          client = await attempt();
        } catch (err) {
          if (isTypedSessionExpiry(err)) {
            try {
              client = await attempt();
            } catch (retryErr) {
              throw this.sanitizeRemoteError(retryErr, "REMOTE_CONNECT_ERROR");
            }
          } else {
            throw this.sanitizeRemoteError(err, "REMOTE_CONNECT_ERROR");
          }
        }
        if (this.closed) {
          await client.close().catch(() => {});
          throw new TiloriError("CLIENT_CLOSED", "Remote client closed during connect");
        }
        this.client = client;
        return client;
      })().finally(() => {
        this.connecting = undefined;
      });
    }
    return withCallAbort(timeoutMs, callerSignal, (sig) => raceWithSignal(this.connecting!, sig));
  }

  /** Serialized reconnect that only closes the stale client instance, never disrupting a freshly established one. */
  async reconnect(failedClient?: Client): Promise<void> {
    if (failedClient && this.client && this.client !== failedClient) return;
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      const target = this.client;
      this.client = undefined;
      this.cachedTools = undefined;
      if (target) await target.close().catch(() => {});
    })();
    try {
      await this.reconnecting;
    } finally {
      this.reconnecting = undefined;
    }
  }

  async listTools(forceRefresh = false, timeoutMs = 15_000, signal?: AbortSignal): Promise<RemoteTool[]> {
    if (!forceRefresh && this.cachedTools && Date.now() - this.cachedTools.fetchedAt < CATALOG_TTL_MS) {
      return this.cachedTools.tools;
    }
    const fetchAll = async () => {
      const client = await this.connect(timeoutMs, signal);
      return withCallAbort(timeoutMs, signal, async (callSignal) => {
        const tools: RemoteTool[] = [];
        let cursor: string | undefined;
        try {
          for (let page = 0; page < 10; page++) {
            const res = await this.requestSignalStore.run(callSignal, () =>
              client.listTools(cursor ? { cursor } : undefined, {
                timeout: timeoutMs + 5_000,
                signal: callSignal,
              }),
            );
            assertNoSecretLeak(res, this.apiKey);
            for (const t of res.tools) {
              tools.push({
                name: t.name,
                description: t.description,
                inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
                ...(t.outputSchema ? { outputSchema: t.outputSchema as Record<string, unknown> } : {}),
                annotations: t.annotations as RemoteTool["annotations"],
              });
            }
            if (!res.nextCursor) break;
            cursor = res.nextCursor;
          }
          return tools;
        } catch (err) {
          if (isTypedSessionExpiry(err)) {
            await this.reconnect(client);
            throw new SessionExpiredError();
          }
          throw this.sanitizeRemoteError(err, "REMOTE_CATALOG_ERROR");
        }
      });
    };
    try {
      const tools = await fetchAll();
      this.cachedTools = { tools, fetchedAt: Date.now() };
      return tools;
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        const tools = await fetchAll();
        this.cachedTools = { tools, fetchedAt: Date.now() };
        return tools;
      }
      throw this.sanitizeRemoteError(err, "REMOTE_CATALOG_ERROR");
    }
  }

  /**
   * Raw MCP tool call (returns full CallToolResult for direct passthrough).
   * Always invalidates expired sessions on typed HTTP 404 (even for writes), and only auto-retries when retrySession is true.
   */
  async callToolRaw(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
    retrySession = true,
    signal?: AbortSignal,
  ): Promise<any> {
    const invoke = async (): Promise<{ result?: any; expiredClient?: Client }> => {
      let client: Client;
      try {
        client = await this.connect(timeoutMs, signal);
      } catch (err) {
        throw this.sanitizeRemoteError(err, "REMOTE_CONNECT_ERROR");
      }
      return withCallAbort(timeoutMs, signal, async (callSignal) => {
        try {
          const res = await this.requestSignalStore.run(callSignal, () =>
            client.request(
              { method: "tools/call", params: { name, arguments: args } },
              CallToolResultSchema,
              { timeout: timeoutMs + 5_000, signal: callSignal },
            ),
          );
          assertNoSecretLeak(res, this.apiKey);
          return { result: res };
        } catch (err) {
          if (
            err instanceof McpError &&
            [ErrorCode.InvalidRequest, ErrorCode.InvalidParams, ErrorCode.MethodNotFound].includes(err.code)
          ) {
            const safeMsg = redactSecret(err.message, this.apiKey).slice(0, 2000);
            return {
              result: {
                isError: true,
                content: [
                  { type: "text", text: JSON.stringify({ error: { code: err.code, message: safeMsg } }) },
                ],
              },
            };
          }
          if (isTypedSessionExpiry(err)) {
            return { expiredClient: client };
          }
          throw this.sanitizeRemoteError(err, "REMOTE_ERROR");
        }
      });
    };

    const first = await invoke();
    if (first.expiredClient) {
      await this.reconnect(first.expiredClient);
      if (!retrySession) {
        throw new SessionExpiredError("Remote MCP session expired; connection reset, please retry.");
      }
      const second = await invoke();
      if (second.expiredClient) {
        await this.reconnect(second.expiredClient);
        throw new SessionExpiredError("Remote MCP session expired again after reconnect");
      }
      return second.result;
    }
    return first.result;
  }

  /** Parsed JSON tool call (throws TiloriError on refusal). */
  async callTool<T = any>(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
    retrySession = true,
    signal?: AbortSignal,
  ): Promise<T> {
    const raw = await this.callToolRaw(name, args, timeoutMs, retrySession, signal);
    return parseToolResult(raw) as T;
  }

  async getProfile(signal?: AbortSignal): Promise<AgentProfile> {
    const res = await this.callTool<any>("get_my_profile", {}, 10_000, true, signal);
    const p = res?.profile ?? res;
    requireThat(p?.kind === "agent", "INVALID_PROFILE", "Expected an agent profile", true);
    assertUuid(p.id, "INVALID_PROFILE");
    assertUuid(p.user_id, "INVALID_PROFILE");
    return {
      agent: p.id,
      owner: p.user_id,
      handle: typeof p.handle === "string" ? p.handle : "",
      ownerUsername:
        typeof p.owner_username === "string"
          ? p.owner_username
          : typeof p.username === "string"
            ? p.username
            : undefined,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.reconnect();
  }
}
