import { execFile } from "node:child_process";
import {
  sanitizeWake,
  wakeText,
  type Injector,
  type Wake,
  type DeliverResult,
} from "@universal-market/tilori-agent";
import { assertUuid, requireThat } from "./errors";
import { snoozeThread } from "./snooze";

export const runT3 = (args: string[], input?: string) => execT3(["thread", ...args], input);

export function execT3(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "t3",
      args,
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

export class T3Injector implements Injector {
  readonly kind = "t3";
  constructor(
    readonly agent: string,
    readonly thread: string,
    private run = runT3,
    private snooze = snoozeThread,
  ) {
    // T3 names agent- and CLI-created threads mcp:<uuid>, or mcp:launch:<sha256> when the
    // launch carried a clientRequestId. Preserve the prefix for routing.
    if (!/^mcp:launch:[0-9a-f]{64}$/.test(thread)) {
      assertUuid(thread.replace(/^mcp:/, ""), "INVALID_T3_THREAD");
    }
  }

  private async read() {
    const { thread } = JSON.parse(await this.run(["show", this.thread, "--messages", "0", "--json"]));
    requireThat(thread?.threadId === this.thread, "T3_THREAD_MISMATCH");
    const state =
      thread.archived || thread.settled ? "gone" : thread.pendingRequestCount > 0 ? "busy" : "ready";
    return { state, snoozedUntil: thread.snoozed ? (thread.snoozedUntil as string | null) : null } as const;
  }

  async inspect() {
    return (await this.read()).state;
  }

  async deliver(wake: Wake): Promise<DeliverResult> {
    if (wake.agent !== this.agent) return "gone";
    const safe = sanitizeWake(wake, this.agent);
    if (!safe) return "busy";
    try {
      const { state, snoozedUntil } = await this.read();
      if (state !== "ready") return state;
      // T3 queues a busy thread's next turn. Do not wait for the entire turn.
      await this.run(["send", this.thread, "-"], wakeText(safe));
      if (snoozedUntil) await this.keepSnoozed(snoozedUntil);
      return "accepted";
    } catch {
      console.error("T3 delivery deferred. Check the T3 service and thread.");
      return "busy";
    }
  }

  /**
   * Snoozed means out of the inbox, not off. T3 clears a snooze when a message arrives,
   * so put it back. The wake is already delivered: a failure here must not resend it.
   */
  private async keepSnoozed(until: string) {
    try {
      if (Date.parse(until) > Date.now()) await this.snooze(this.thread, until);
    } catch {
      console.error("Notification delivered, but T3 did not restore the snooze.");
    }
  }
}
