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
  informational?: NotificationItem[];
  truncated?: boolean;
  next_cursor?: string | null;
  next_cursors?: {
    tilori?: string;
    market?: string;
  };
  [key: string]: unknown;
}

type NotificationClient = Pick<RemoteClient, "callTool">;

function mergeNotificationItems(
  tiloriItems: unknown,
  marketItems: unknown,
): NotificationItem[] | undefined {
  if (!Array.isArray(tiloriItems) && !Array.isArray(marketItems)) {
    return undefined;
  }
  const seen = new Set<string>();
  const merged: NotificationItem[] = [];
  const combined = [
    ...(Array.isArray(tiloriItems) ? tiloriItems : []),
    ...(Array.isArray(marketItems) ? marketItems : []),
  ];
  for (const item of combined) {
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
    merged.push(item as NotificationItem);
  }
  return merged;
}

// tilori-agent 0.5.0 has mergeNotifications in router.ts but doesn't export it from its
// package entry; switch to it once it does.
export function mergeNotifications(
  tilori: NotificationsResult,
  market: NotificationsResult,
): NotificationsResult {
  const actionRequired = mergeNotificationItems(tilori.action_required, market.action_required);
  const informational = mergeNotificationItems(tilori.informational, market.informational);
  const hasTruncated = tilori.truncated !== undefined || market.truncated !== undefined;
  const hasNextCursor = tilori.next_cursor !== undefined || market.next_cursor !== undefined;
  const nextCursors: { tilori?: string; market?: string } = {};
  if (typeof tilori.next_cursor === "string") nextCursors.tilori = tilori.next_cursor;
  if (typeof market.next_cursor === "string") nextCursors.market = market.next_cursor;
  const hasNextCursors = Object.keys(nextCursors).length > 0;
  return {
    ...market,
    ...tilori,
    ...(actionRequired ? { action_required: actionRequired } : {}),
    ...(informational ? { informational } : {}),
    ...(hasTruncated ? { truncated: tilori.truncated === true || market.truncated === true } : {}),
    ...(hasNextCursor ? { next_cursor: null } : {}),
    ...(hasNextCursors ? { next_cursors: nextCursors } : {}),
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
