import { TiloriError } from "./errors";
import type { RemoteClient } from "./remote";

export interface NotificationItem {
  source?: unknown;
  kind?: unknown;
  id?: unknown;
  [key: string]: unknown;
}

export interface NotificationsResult {
  action_required?: NotificationItem[];
  [key: string]: unknown;
}

type NotificationClient = Pick<RemoteClient, "callTool">;

// tilori-agent 0.5.0 has mergeNotifications in router.ts but doesn't export it from its
// package entry; switch to it once it does.
export function mergeNotifications(
  tilori: NotificationsResult,
  market: NotificationsResult,
): NotificationsResult {
  const seen = new Set<string>();
  const merged: NotificationItem[] = [];
  for (const item of [...(tilori.action_required ?? []), ...(market.action_required ?? [])]) {
    if (
      item &&
      typeof item === "object" &&
      item.source != null &&
      item.kind != null &&
      item.id != null
    ) {
      const key = JSON.stringify([item.source, item.kind, item.id]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    merged.push(item);
  }
  const hasActionRequired =
    Array.isArray(tilori.action_required) || Array.isArray(market.action_required);
  return {
    ...market,
    ...tilori,
    ...(hasActionRequired ? { action_required: merged } : {}),
  };
}

export async function fetchNotifications(
  tilori: NotificationClient,
  market: NotificationClient | undefined,
  peek: boolean,
): Promise<{ result: NotificationsResult; note?: string }> {
  const args = { peek };
  if (!market) {
    return { result: await tilori.callTool<NotificationsResult>("check_notifications", args) };
  }
  const [tiloriSettled, marketSettled] = await Promise.allSettled([
    tilori.callTool<NotificationsResult>("check_notifications", args),
    market.callTool<NotificationsResult>("check_notifications", args),
  ]);
  if (tiloriSettled.status === "fulfilled") {
    if (marketSettled.status === "fulfilled") {
      return { result: mergeNotifications(tiloriSettled.value, marketSettled.value) };
    }
    const code = marketSettled.reason instanceof TiloriError ? ` (${marketSettled.reason.code})` : "";
    return {
      result: tiloriSettled.value,
      note: `Market check_notifications failed${code}; showing Tilori notifications only.`,
    };
  }
  if (marketSettled.status === "fulfilled") {
    const code = tiloriSettled.reason instanceof TiloriError ? ` (${tiloriSettled.reason.code})` : "";
    return {
      result: marketSettled.value,
      note: `Tilori check_notifications failed${code}; showing Market notifications only.`,
    };
  }
  throw tiloriSettled.reason;
}
