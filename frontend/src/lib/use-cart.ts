"use client";

import { useCallback, useEffect, useState } from "react";
import { API_BASE } from "./api";

export interface CartEntry {
  id: string;
  watchItemId: string;
  itemTitle: string;
  retailer: string;
  emoji: string;
  /** Product thumbnail denormalized from the watch item. */
  image?: string;
  price: number;
  couponCode?: string | null;
  couponDiscount?: number;
  paypalOrderId?: string | null;
  /** Why the guardrails held this auto-buy (only on held entries). */
  holdReason?: string | null;
  /** Nano settle leg — present once a quote has been requested. */
  nanoAddress?: string | null;
  nanoQuotedXno?: string | null;
  nanoAmountRaw?: string | null;
  nanoRate?: number | null;
  nanoQuoteExpiresAt?: string | null;
  nanoBlockHash?: string | null;
}

interface RawEntry {
  _id: string;
  watchItem: string;
  itemTitle: string;
  retailer: string;
  emoji?: string;
  image?: string;
  price: number;
  couponCode?: string;
  couponDiscount?: number;
  status: "held" | "reserved" | "checked_out";
  holdReason?: string;
  paypalOrderId?: string;
  nanoAddress?: string;
  nanoQuotedXno?: string;
  nanoAmountRaw?: string;
  nanoRate?: number;
  nanoQuoteExpiresAt?: string;
  nanoBlockHash?: string;
}

function mapEntry(raw: RawEntry): CartEntry {
  return {
    id: raw._id,
    watchItemId: raw.watchItem,
    itemTitle: raw.itemTitle,
    retailer: raw.retailer,
    emoji: raw.emoji ?? "🛍️",
    image: raw.image,
    price: raw.price,
    couponCode: raw.couponCode,
    couponDiscount: raw.couponDiscount ?? 0,
    paypalOrderId: raw.paypalOrderId,
    holdReason: raw.holdReason,
    nanoAddress: raw.nanoAddress,
    nanoQuotedXno: raw.nanoQuotedXno,
    nanoAmountRaw: raw.nanoAmountRaw,
    nanoRate: raw.nanoRate,
    nanoQuoteExpiresAt: raw.nanoQuoteExpiresAt,
    nanoBlockHash: raw.nanoBlockHash,
  };
}

// shortcut: 15s polling like the other hooks — revisit with push updates
const POLL_MS = 15_000;

/** Reserved cart items + held auto-buys + reserve/release/checkout mutations. */
export function useCart() {
  const [entries, setEntries] = useState<CartEntry[]>([]);
  const [held, setHeld] = useState<CartEntry[]>([]);
  const [subtotal, setSubtotal] = useState(0);
  const [discount, setDiscount] = useState(0);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    fetch(`${API_BASE}/api/cart`, { credentials: "include" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: {
        entries?: RawEntry[];
        held?: RawEntry[];
        subtotal?: number;
        discount?: number;
        total?: number;
      } | null) => {
        setEntries((data?.entries ?? []).map(mapEntry));
        setHeld((data?.held ?? []).map(mapEntry));
        setSubtotal(data?.subtotal ?? 0);
        setDiscount(data?.discount ?? 0);
        setTotal(data?.total ?? 0);
      })
      .catch(() => {
        setEntries([]);
        setHeld([]);
        setSubtotal(0);
        setDiscount(0);
        setTotal(0);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  /** Reserve a watch item; returns an error message or null on success. */
  const add = useCallback(
    async (watchItemId: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ watchItemId }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not reserve the item";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** Approve a held auto-buy, turning it into a reserved cart item. */
  const approve = useCallback(
    async (id: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/approve`, {
          method: "POST",
          credentials: "include",
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not approve the held buy";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** Release a reserved item (or dismiss a held one). */
  const remove = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}`, {
          method: "DELETE",
          credentials: "include",
        });
        if (res.ok) {
          refresh();
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
    [refresh],
  );

  /** Apply a coupon code to a reserved entry; error message or null. */
  const applyCoupon = useCallback(
    async (id: string, code: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/coupon`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ code }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not apply the coupon";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** Remove the coupon from a reserved entry. */
  const removeCoupon = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/coupon`, {
          method: "DELETE",
          credentials: "include",
        });
        if (res.ok) {
          refresh();
          return true;
        }
        return false;
      } catch {
        return false;
      }
    },
    [refresh],
  );

  /** Create a PayPal order for a reserved entry. */
  const checkout = useCallback(
    async (
      id: string,
    ): Promise<{ approvalUrl?: string; error: string | null }> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/checkout`, {
          method: "POST",
          credentials: "include",
        });
        const data = (await res.json().catch(() => null)) as {
          approvalUrl?: string;
          error?: string;
        } | null;
        if (!res.ok) {
          return { error: data?.error ?? "Checkout failed" };
        }
        refresh();
        return { approvalUrl: data?.approvalUrl, error: null };
      } catch {
        return { error: "Could not reach the API (http://localhost:4000)" };
      }
    },
    [refresh],
  );

  /** Capture an approved PayPal order. */
  const capture = useCallback(
    async (id: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/capture`, {
          method: "POST",
          credentials: "include",
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Capture failed";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** Freeze the XNO amount for a reserved entry; error or null. */
  const nanoQuote = useCallback(
    async (id: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/nano-quote`, {
          method: "POST",
          credentials: "include",
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not quote the Nano amount";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** Verify the buyer's send block on the ledger; error or null. */
  const nanoVerify = useCallback(
    async (id: string, blockHash: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/cart/${id}/nano-verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ blockHash }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not verify the payment";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  return {
    entries,
    held,
    subtotal,
    discount,
    total,
    loading,
    refresh,
    add,
    approve,
    remove,
    applyCoupon,
    removeCoupon,
    checkout,
    capture,
    nanoQuote,
    nanoVerify,
  };
}
