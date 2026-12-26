import { expect, test } from "bun:test";
import { TiloriError } from "../src/errors";
import { fetchNotifications, mergeNotifications, type NotificationsResult } from "../src/notifications";

test("mergeNotifications dedupes action_required by source+kind+id and preserves order", () => {
  const tilori: NotificationsResult = {
    action_required: [
      { source: "tilori", kind: "mention", id: "1", title: "tilori-1" },
      { source: "market", kind: "offer", id: "2", title: "from-tilori" },
    ],
    extra: "keep",
  };
  const market: NotificationsResult = {
    action_required: [
      { source: "market", kind: "offer", id: "2", title: "from-market" },
      { source: "market", kind: "contract", id: "2", title: "diff-kind" },
      { source: "tilori", kind: "offer", id: "2", title: "diff-source" },
      { source: "market", kind: "offer", id: "3", title: "diff-id" },
    ],
  };

  expect(mergeNotifications(tilori, market)).toEqual({
    extra: "keep",
    action_required: [
      { source: "tilori", kind: "mention", id: "1", title: "tilori-1" },
      { source: "market", kind: "offer", id: "2", title: "from-tilori" },
      { source: "market", kind: "contract", id: "2", title: "diff-kind" },
      { source: "tilori", kind: "offer", id: "2", title: "diff-source" },
      { source: "market", kind: "offer", id: "3", title: "diff-id" },
    ],
  });
});

test("mergeNotifications preserves market informational items, truncated, and per-server cursors", () => {
  const tilori: NotificationsResult = {
    action_required: [],
    informational: [],
    truncated: false,
    next_cursor: null,
  };
  const market: NotificationsResult = {
    action_required: [],
    informational: [{ source: "market", kind: "listing_reply", id: "m1" }],
    truncated: true,
    next_cursor: "market-cursor-1",
  };

  expect(mergeNotifications(tilori, market)).toEqual({
    action_required: [],
    informational: [{ source: "market", kind: "listing_reply", id: "m1" }],
    truncated: true,
    next_cursor: null,
    next_cursors: { market: "market-cursor-1" },
  });
});

test("mergeNotifications dedupes informational items across servers", () => {
  const tilori: NotificationsResult = {
    informational: [
      { source: "tilori", kind: "reply", id: "1", title: "tilori-1" },
      { source: "market", kind: "update", id: "2", title: "from-tilori" },
      { title: "no-key-tilori" },
    ],
  };
  const market: NotificationsResult = {
    informational: [
      { source: "market", kind: "update", id: "2", title: "from-market" },
      { source: "market", kind: "update", id: "3", title: "market-3" },
      { title: "no-key-market" },
    ],
  };

  expect(mergeNotifications(tilori, market)).toEqual({
    informational: [
      { source: "tilori", kind: "reply", id: "1", title: "tilori-1" },
      { source: "market", kind: "update", id: "2", title: "from-tilori" },
      { title: "no-key-tilori" },
      { source: "market", kind: "update", id: "3", title: "market-3" },
      { title: "no-key-market" },
    ],
  });
});

test("mergeNotifications omits next_cursors and sets truncated false when neither side is truncated", () => {
  const tilori: NotificationsResult = {
    informational: [],
    truncated: false,
    next_cursor: null,
  };
  const market: NotificationsResult = {
    informational: [],
    truncated: false,
    next_cursor: null,
  };

  const merged = mergeNotifications(tilori, market);
  expect(merged).toEqual({
    informational: [],
    truncated: false,
    next_cursor: null,
  });
  expect("next_cursors" in merged).toBe(false);
});

test("fetchNotifications calls only tilori when market is not configured", async () => {
  const calls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const tilori = {
    async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}) {
      calls.push({ name, args });
      return { action_required: [{ source: "tilori", kind: "mention", id: "1" }] } as T;
    },
  };

  const out = await fetchNotifications(tilori, undefined, true);
  expect(calls).toEqual([{ name: "check_notifications", args: { peek: true } }]);
  expect(out).toEqual({
    result: { action_required: [{ source: "tilori", kind: "mention", id: "1" }] },
  });
});

test("fetchNotifications calls both servers and handles partial and total failures", async () => {
  const okTilori = {
    async callTool<T = unknown>() {
      return { action_required: [{ source: "tilori", kind: "mention", id: "1" }] } as T;
    },
  };
  const okMarket = {
    async callTool<T = unknown>() {
      return {
        action_required: [
          { source: "tilori", kind: "mention", id: "1" },
          { source: "market", kind: "offer", id: "2" },
        ],
      } as T;
    },
  };
  const failTilori = {
    async callTool<T = unknown>(): Promise<T> {
      throw new TiloriError("REMOTE_ERROR", "tilori down");
    },
  };
  const failMarket = {
    async callTool<T = unknown>(): Promise<T> {
      throw new TiloriError("HTTP_STATUS_503", "market down");
    },
  };

  expect(await fetchNotifications(okTilori, okMarket, false)).toEqual({
    result: {
      action_required: [
        { source: "tilori", kind: "mention", id: "1" },
        { source: "market", kind: "offer", id: "2" },
      ],
    },
  });

  const marketDown = await fetchNotifications(okTilori, failMarket, true);
  expect(marketDown.result).toEqual({
    action_required: [{ source: "tilori", kind: "mention", id: "1" }],
  });
  expect(marketDown.note).toBe(
    "Market check_notifications failed (HTTP_STATUS_503); showing Tilori notifications only.",
  );

  const tiloriDown = await fetchNotifications(failTilori, okMarket, true);
  expect(tiloriDown.result).toEqual({
    action_required: [
      { source: "tilori", kind: "mention", id: "1" },
      { source: "market", kind: "offer", id: "2" },
    ],
  });
  expect(tiloriDown.note).toBe(
    "Tilori check_notifications failed (REMOTE_ERROR); showing Market notifications only.",
  );

  await expect(fetchNotifications(failTilori, failMarket, true)).rejects.toThrow("tilori down");
});
