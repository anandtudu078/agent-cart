"use client";

import { useCallback, useEffect, useState } from "react";
import { API_BASE } from "./api";

export type WatchStatus = "watching" | "drop" | "paused";

/** Where the last price came from: live fetch, or why it wasn't. */
export type FetchStatus = "ok" | "stale" | "error" | "simulated";

/** Observed price range — is today's price actually near its floor? */
export interface PriceRange {
  low: number;
  high: number;
  points: number;
  /** Current price above the lowest observed, in % (0 = at the low). */
  aboveLowPct: number;
}

/** Buy-now-or-wait verdict from the item's own price history. */
export type TrendVerdict = "rising" | "falling" | "flat" | "insufficient";

export interface Trend {
  verdict: TrendVerdict;
  /** % change of the newer half of the series vs the older half. */
  changePct: number;
}

/** 7-day price forecast from daily average history. */
export type ForecastAdvice = "buy" | "wait" | "hold" | "insufficient";

export interface Forecast {
  advice: ForecastAdvice;
  /** Expected price 7 days after the newest point. */
  projectedPrice: number;
  /** Projected change vs the current price, in %. */
  changePct: number;
}

/** One retailer's offer for a watched product. */
export interface OfferInfo {
  retailer: string;
  price: number;
  url?: string;
  fetchStatus: FetchStatus;
}

export interface WatchedItem {
  id: string;
  title: string;
  retailer: string;
  /** Other retailers for the same product; empty = single-retailer row. */
  offers: OfferInfo[];
  emoji: string;
  /** Product thumbnail scraped from the page; absent on manual rows. */
  image?: string;
  price: number;
  target: number;
  deltaPct: number;
  status: WatchStatus;
  autoBuy: boolean;
  fetchStatus: FetchStatus;
  lastFetchError?: string;
  /** false = the last live fetch reported the item sold out. */
  inStock: boolean;
  trend: Trend;
  range: PriceRange | null;
  forecast: Forecast | null;
  updated: string;
}

interface RawItem {
  _id: string;
  title: string;
  retailer: string;
  offers?: {
    retailer: string;
    price: number;
    url?: string;
    fetchStatus?: FetchStatus;
  }[];
  emoji?: string;
  image?: string;
  price: number;
  targetPrice: number;
  deltaPct?: number;
  status: WatchStatus;
  autoBuy?: boolean;
  fetchStatus?: FetchStatus;
  lastFetchError?: string;
  inStock?: boolean;
  trend?: Trend;
  range?: PriceRange | null;
  forecast?: Forecast | null;
  lastCheckedAt?: string;
  createdAt?: string;
}

function timeAgo(iso?: string): string {
  if (!iso) return "—";
  const ms = Date.now() - new Date(iso).getTime();
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

/** Result of POST /api/watch-items/import: counts plus rows skipped. */
export interface ImportResult {
  imported: number;
  skipped: { row: number; error: string }[];
}

/** Fields the create form sends to POST /api/watch-items. */
export interface NewWatchItem {
  title: string;
  retailer: string;
  price: number;
  targetPrice: number;
  /** Product page — when set, the agent fetches the live price from it. */
  url?: string;
  /** Product thumbnail read off that page by the resolve step. */
  image?: string;
  /**
   * Every retailer selling this product, primary first. When set the row is
   * priced by comparison — the cheapest offer becomes the headline.
   */
  offers?: { retailer: string; price: number; url?: string }[];
}

/** Map one API row to the shape the UI renders. */
function toWatchedItem(item: RawItem): WatchedItem {
  return {
    id: item._id,
    title: item.title,
    retailer: item.retailer,
    offers: (item.offers ?? []).map((offer) => ({
      retailer: offer.retailer,
      price: offer.price,
      url: offer.url,
      fetchStatus: offer.fetchStatus ?? "simulated",
    })),
    emoji: item.emoji ?? "🛍️",
    image: item.image,
    price: item.price,
    target: item.targetPrice,
    deltaPct: item.deltaPct ?? 0,
    status: item.status,
    autoBuy: item.autoBuy ?? false,
    fetchStatus: item.fetchStatus ?? "simulated",
    lastFetchError: item.lastFetchError,
    inStock: item.inStock ?? true,
    trend: item.trend ?? { verdict: "insufficient", changePct: 0 },
    range: item.range ?? null,
    forecast: item.forecast ?? null,
    updated: timeAgo(item.lastCheckedAt ?? item.createdAt),
  };
}

function mapItems(raw?: RawItem[]): WatchedItem[] {
  return (raw ?? []).map(toWatchedItem);
}

/** Live watchlist from GET /api/watch-items, with add/remove mutations. */
export function useWatchItems() {
  const [items, setItems] = useState<WatchedItem[]>([]);
  const [loading, setLoading] = useState(true);
  // true while the SSE watchlist stream is open
  const [connected, setConnected] = useState(false);

  const refresh = useCallback(() => {
    fetch(`${API_BASE}/api/watch-items`, { credentials: "include" })
      .then((res) => (res.ok ? res.json() : { items: [] }))
      .then((data: { items?: RawItem[] }) => {
        setItems(mapItems(data.items));
      })
      .catch(() => setItems([]))
      .finally(() => setLoading(false));
  }, []);

  useEffect(refresh, [refresh]);

  // live watchlist: the server pushes the full list whenever a row changes
  // (agent cycle, edit, bulk action), so no client-side polling is needed.
  // EventSource reconnects on its own when the connection drops.
  useEffect(() => {
    if (typeof window === "undefined" || !("EventSource" in window)) return;
    const source = new EventSource(`${API_BASE}/api/watch-items/stream`, {
      withCredentials: true,
    });
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (msg) => {
      try {
        const data = JSON.parse(msg.data) as { items?: RawItem[] };
        setItems(mapItems(data.items));
        setLoading(false);
      } catch {
        // ignore a malformed frame — the next change re-syncs the list
      }
    };
    return () => source.close();
  }, []);

  /** Import watch items from CSV text; returns counts or an error message. */
  const importCsv = useCallback(
    async (csv: string): Promise<{ error: string } | ImportResult> => {
      try {
        const res = await fetch(`${API_BASE}/api/watch-items/import`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ csv }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return { error: data?.error ?? "Could not import the CSV" };
        }
        const result = (await res.json()) as ImportResult;
        refresh();
        return result;
      } catch {
        return { error: "Could not reach the API (http://localhost:4000)" };
      }
    },
    [refresh],
  );

  /** POST a new watch item; returns an error message or null on success. */
  const add = useCallback(
    async (input: NewWatchItem): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/watch-items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(input),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not add the item — is the API running?";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** PATCH a watch item (status/target); returns an error or null on success. */
  const setItem = useCallback(
    async (
      id: string,
      patch: { status?: WatchStatus; targetPrice?: number; autoBuy?: boolean },
    ): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/watch-items/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(patch),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "could not update the item";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  // shortcut: one PATCH per row — the API caps writes at 60/min, so a very
  // large selection can partially fail; add a bulk endpoint when lists grow
  /** PATCH many items at once (bulk pause/resume); error message or null. */
  const setMany = useCallback(
    async (
      ids: string[],
      patch: { status?: WatchStatus },
    ): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/watch-items/bulk`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ ids, patch }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          };
          return data?.error ?? "Could not bulk-update items";
        }
        const { results } = (await res.json()) as { results: boolean[] };
        refresh();
        const failed = results.filter((ok) => !ok).length;
        return failed
          ? `${failed} item${failed === 1 ? "" : "s"} could not be updated`
          : null;
      } catch {
        refresh();
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** DELETE many items at once; error message or null. */
  const removeMany = useCallback(
    async (ids: string[]): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/watch-items/bulk`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ ids }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          };
          return data?.error ?? "Could not bulk-remove items";
        }
        const { results } = (await res.json()) as { results: boolean[] };
        refresh();
        const failed = results.filter((ok) => !ok).length;
        return failed
          ? `${failed} item${failed === 1 ? "" : "s"} could not be removed`
          : null;
      } catch {
        refresh();
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** DELETE a watch item; returns true on success. */
  const remove = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        const res = await fetch(`${API_BASE}/api/watch-items/${id}`, {
          method: "DELETE",
          credentials: "include",
        });
        if (res.ok) {
          setItems((prev) => prev.filter((item) => item.id !== id));
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
    [],
  );

  /** Get price history for a specific watch item. */
  const getPriceHistory = useCallback(
    async (options: { limit?: number; kind?: "buy" | "alert" | "scan" | "info" } = {}) => {
      const { limit = 30, kind } = options;
      const url = new URL(`${API_BASE}/api/history/item/${items[0]?.id ?? ""}`); // fallback
      url.searchParams.set("limit", String(limit));
      if (kind) url.searchParams.set("kind", kind);
      try {
        const res = await fetch(url.toString(), { credentials: "include" });
        if (!res.ok) throw new Error("Failed to fetch price history");
        return await res.json();
      } catch (err) {
        console.error("Price history error:", err);
        return null;
      }
    },
    [items],
  );

  /** Open price history section for a watch item. */
  const openPriceHistory = useCallback(
    (itemId: string, options?: { limit?: number; kind?: "buy" | "alert" | "scan" | "info" }) => {
      // Could navigate to a dedicated history page or open a modal
      // For now, console log (or integrate with existing refresh)
      console.log("Price history requested for item:", itemId, options);
    },
    [],
  );

  return {
    items,
    loading,
    connected,
    refresh,
    add,
    importCsv,
    remove,
    setItem,
    setMany,
    removeMany,
    openPriceHistory,
    getPriceHistory,
  };
}
