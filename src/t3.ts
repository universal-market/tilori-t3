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

const ordinal = (runId: string) => Number(/:ordinal:(\d+)$/.exec(runId)?.[1]);

export class T3Injector implements Injector {
  readonly kind = "t3";
  /** Our wake still waiting in T3's queue, and the newest signal held back behind it. */
  private queued: { runId: string; heldSeq?: number } | null = null;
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

  private async read(messageCount = 0) {
    const { thread, messages } = JSON.parse(
      await this.run(["show", this.thread, "--messages", String(messageCount), "--json"]),
    );
    requireThat(thread?.threadId === this.thread, "T3_THREAD_MISMATCH");
    const state =
      thread.archived || thread.settled ? "gone" : thread.pendingRequestCount > 0 ? "busy" : "ready";
    return {
      state,
      snoozedUntil: thread.snoozed ? (thread.snoozedUntil as string | null) : null,
      status: thread.status as string | undefined,
      activeRunId: thread.activeRunId as string | null | undefined,
      runIds: (messages ?? []).map((message: { runId?: string }) => message.runId) as (string | undefined)[],
    } as const;
  }

  async inspect() {
    return (await this.read()).state;
  }

  async deliver(wake: Wake): Promise<DeliverResult> {
    if (wake.agent !== this.agent) return "gone";
    const safe = sanitizeWake(wake, this.agent);
    if (!safe) return "busy";
    try {
      const thread = await this.read(this.queued ? 100 : 0);
      const { state, snoozedUntil } = thread;
      if (state !== "ready") return state;
      if (this.queued) {
        const place = this.place(this.queued.runId, thread);
        if (place === "waiting") {
          // One queued wake is enough: its check will also find this. Hold this one in
          // case the queued one is cancelled.
          this.queued.heldSeq = safe.seq;
          return "busy";
        }
        const covered = place === "ran" && safe.seq !== undefined && safe.seq === this.queued.heldSeq;
        this.queued = null;
        if (covered) return "accepted";
      }
      // T3 queues a busy thread's next turn. Do not wait for the entire turn.
      this.track(await this.run(["send", this.thread, "-", "--json"], wakeText(safe)));
      if (snoozedUntil) await this.keepSnoozed(snoozedUntil);
      return "accepted";
    } catch {
      console.error("T3 delivery deferred. Check the T3 service and thread.");
      return "busy";
    }
  }

  /** Remember a wake T3 queued. It is already sent, so an unreadable reply must not resend it. */
  private track(reply: string) {
    try {
      const { runId, delivery } = JSON.parse(reply);
      if (delivery === "queued" && typeof runId === "string") this.queued = { runId };
    } catch {
      console.error("T3 did not say whether the notification was queued.");
    }
  }

  /** T3 shows a queued message only once its run starts, and never if it was cancelled. */
  private place(runId: string, thread: Awaited<ReturnType<T3Injector["read"]>>) {
    const { activeRunId, runIds, status } = thread;
    if (activeRunId === runId || runIds.includes(runId)) return "ran";
    if (activeRunId ? !(ordinal(activeRunId) > ordinal(runId)) : status === "queued") return "waiting";
    return "cancelled";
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
