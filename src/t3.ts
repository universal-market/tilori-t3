import { execFile } from "node:child_process";
import {
  sanitizeWake,
  wakeText,
  type Injector,
  type Wake,
  type DeliverResult,
} from "@universal-market/tilori-agent";
import { assertUuid, requireThat } from "./errors";

/** Market read tools named in backticks by tilori-agent's wakeText(). */
const MARKET_WAKE_TOOLS = new Set([
  "get_transaction",
  "get_execution",
  "get_pr_work_offer",
  "get_work_offer",
]);

export function runT3(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "t3",
      ["thread", ...args],
      {
        timeout: 20_000,
        maxBuffer: 1024 * 1024,
        cwd: "/",
      },
      (error, stdout) => {
        if (error) reject(new Error("T3 command failed. Check the running server and thread ID."));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => reject(new Error("T3 closed stdin.")));
    child.stdin?.end(input);
  });
}

function render(wake: Wake) {
  const { plugin_update, tools_changed, ...rest } = wake;
  const text = wakeText(rest).replace(/`([a-z_]+)`/g, (token, name) =>
    MARKET_WAKE_TOOLS.has(name) ? "`market_" + name + "`" : token,
  );
  return (
    text +
    (tools_changed ? " Refresh your MCP tool list." : "") +
    (plugin_update ? " Check for a Tilori update." : "")
  );
}

export class T3Injector implements Injector {
  readonly kind = "t3";
  constructor(
    readonly agent: string,
    readonly thread: string,
    private run = runT3,
  ) {
    // T3 names agent- and CLI-created threads mcp:<uuid>, or mcp:launch:<sha256> when the
    // launch carried a clientRequestId. Preserve the prefix for routing.
    if (!/^mcp:launch:[0-9a-f]{64}$/.test(thread)) {
      assertUuid(thread.replace(/^mcp:/, ""), "INVALID_T3_THREAD");
    }
  }

  async inspect() {
    const { thread } = JSON.parse(await this.run(["show", this.thread, "--messages", "0", "--json"]));
    requireThat(thread?.threadId === this.thread, "T3_THREAD_MISMATCH");
    if (thread.archived || thread.settled) return "gone";
    if (thread.snoozed || thread.pendingRequestCount > 0) return "busy";
    return "ready";
  }

  async deliver(wake: Wake): Promise<DeliverResult> {
    if (wake.agent !== this.agent) return "gone";
    const safe = sanitizeWake(wake, this.agent);
    if (!safe) return "busy";
    try {
      const state = await this.inspect();
      if (state !== "ready") return state;
      // T3 queues a busy thread's next turn. Do not wait for the entire turn.
      await this.run(["send", this.thread, "-"], render(safe));
      return "accepted";
    } catch {
      console.error("T3 delivery deferred. Check the T3 service and thread.");
      return "busy";
    }
  }
}
