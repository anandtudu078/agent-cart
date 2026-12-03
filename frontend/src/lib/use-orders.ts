"use client";

import { useCallback, useEffect, useState } from "react";
import { API_BASE } from "./api";

export interface Order {
  id: string;
  watchItemId: string;
  itemTitle: string;
  retailer: string;
  emoji: string;
  price: number;
  currency: string;
  status: "held" | "reserved" | "checked_out";
  orderStatus: "ordered" | "shipped" | "delivered" | "cancelled";
  trackingNumber?: string | null;
  carrier?: string | null;
  estimatedDelivery?: string | null;
  orderedAt?: string | null;
  capturedAt?: string | null;
  couponCode?: string | null;
  couponDiscount?: number;
  paypalOrderId?: string | null;
  nanoBlockHash?: string | null;
}

interface RawOrder {
  _id: string;
  watchItem: string;
  itemTitle: string;
  retailer: string;
  emoji?: string;
  price: number;
  currency?: string;
  status: "held" | "reserved" | "checked_out";
  orderStatus?: string;
  trackingNumber?: string;
  carrier?: string;
  estimatedDelivery?: string;
  orderedAt?: string;
  capturedAt?: string;
  couponCode?: string;
  couponDiscount?: number;
  paypalOrderId?: string;
  nanoBlockHash?: string;
}

function mapOrder(raw: RawOrder): Order {
  return {
    id: raw._id,
    watchItemId: raw.watchItem,
    itemTitle: raw.itemTitle,
    retailer: raw.retailer,
    emoji: raw.emoji ?? "🛍️",
    price: raw.price,
    currency: raw.currency ?? "USD",
    status: raw.status,
    orderStatus: (raw.orderStatus ?? "ordered") as Order["orderStatus"],
    trackingNumber: raw.trackingNumber ?? null,
    carrier: raw.carrier ?? null,
    estimatedDelivery: raw.estimatedDelivery ?? null,
    orderedAt: raw.orderedAt ?? null,
    capturedAt: raw.capturedAt ?? null,
    couponCode: raw.couponCode ?? null,
    couponDiscount: raw.couponDiscount ?? 0,
    paypalOrderId: raw.paypalOrderId ?? null,
    nanoBlockHash: raw.nanoBlockHash ?? null,
  };
}

// shortcut: 15s polling like the other hooks — revisit with push updates
const POLL_MS = 15_000;

/** Past orders (checked-out cart entries) + status/tracking mutations. */
export function useOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    fetch(`${API_BASE}/api/orders`, { credentials: "include" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { orders?: RawOrder[] } | null) => {
        setOrders((data?.orders ?? []).map(mapOrder));
      })
      .catch(() => {
        setOrders([]);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  /** Update an order's status / tracking / carrier / estimated delivery. */
  const update = useCallback(
    async (
      id: string,
      patch: {
        orderStatus?: string;
        trackingNumber?: string;
        carrier?: string;
        estimatedDelivery?: string;
      },
    ): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/orders/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(patch),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not update the order";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  /** Remove an order record. */
  const remove = useCallback(
    async (id: string): Promise<string | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/orders/${id}`, {
          method: "DELETE",
          credentials: "include",
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          return data?.error ?? "Could not remove the order";
        }
        refresh();
        return null;
      } catch {
        return "Could not reach the API (http://localhost:4000)";
      }
    },
    [refresh],
  );

  return { orders, loading, refresh, update, remove };
}
