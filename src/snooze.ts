import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execT3 } from "./t3";
import { requireThat } from "./errors";

/** T3's current client protocol. A server that moves past it refuses the connection. */
const PROTOCOL = "2";
const TIMEOUT_MS = 10_000;

/** The local server's address, read from the same file the t3 CLI uses. */
function serverOrigin(): string {
  const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
  const { origin } = JSON.parse(readFileSync(join(home, "userdata", "server-runtime.json"), "utf8"));
  const url = new URL(origin);
  // The session token must never leave this machine.
  requireThat(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "T3_NOT_LOCAL");
  return url.origin;
}

/**
 * Snooze a thread until the given time. The t3 CLI has no snooze command, so this
 * sends the one the T3 app sends, with a one-minute session that is then revoked.
 */
export async function snoozeThread(threadId: string, until: string): Promise<void> {
  const origin = serverOrigin();
  const session = JSON.parse(
    await execT3([
      "auth", "session", "issue",
      "--scope", "orchestration:operate",
      "--ttl", "1m",
      "--label", "tilori-t3 snooze",
      "--json",
    ]),
  );
  try {
    await dispatchSnooze(origin, session.token, threadId, until);
  } finally {
    await execT3(["auth", "session", "revoke", session.sessionId]).catch(() => {});
  }
}

export function dispatchSnooze(
  origin: string,
  token: string,
  threadId: string,
  snoozedUntil: string,
  timeoutMs = TIMEOUT_MS,
): Promise<void> {
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("orchestrationProtocol", PROTOCOL);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as any);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      socket.close();
      if (ok) resolve();
      else reject(new Error("T3 did not restore the snooze."));
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.dispatchCommand",
          payload: { type: "thread.snooze", commandId: crypto.randomUUID(), threadId, snoozedUntil },
          headers: [],
        }),
      );
    socket.onmessage = ({ data }) => {
      try {
        const reply = JSON.parse(String(data));
        if (reply._tag === "Exit") finish(reply.exit?._tag === "Success");
        else if (reply._tag === "Defect") finish(false);
      } catch {
        finish(false);
      }
    };
    socket.onerror = () => finish(false);
    socket.onclose = () => finish(false);
  });
}
