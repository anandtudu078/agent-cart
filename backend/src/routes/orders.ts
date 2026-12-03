import { Router } from "express";
import type { Types } from "mongoose";
import {
  ActivityEvent,
  CartEntry,
  HistoryEntry,
  type CartEntryDoc,
} from "../models/index.js";
import { isOwnedBy, ownedByUser } from "../middleware/auth.js";

export const ordersRouter = Router();

async function log(
  level: "info" | "ok" | "warn" | "buy",
  message: string,
  owner?: Types.ObjectId | string | null,
): Promise<void> {
  await ActivityEvent.create({ level, message, source: "orders", owner });
}

/**
 * Validate a PATCH /api/orders/:id body.
 * Returns the normalized update or a { ok: false, error } rejection.
 */
export function validateOrderUpdate(
  body: unknown,
): {
  ok: true;
  value: {
    orderStatus?: string;
    trackingNumber?: string;
    carrier?: string;
    estimatedDelivery?: Date;
  };
} | { ok: false; error: string } {
  const raw = (body ?? {}) as Record<string, unknown>;
  const allowedStatuses = ["ordered", "shipped", "delivered", "cancelled"];

  const value: {
    orderStatus?: string;
    trackingNumber?: string;
    carrier?: string;
    estimatedDelivery?: Date;
  } = {};

  if (raw.orderStatus !== undefined) {
    if (typeof raw.orderStatus !== "string" || !allowedStatuses.includes(raw.orderStatus)) {
      return {
        ok: false,
        error: "orderStatus must be ordered | shipped | delivered | cancelled",
      };
    }
    value.orderStatus = raw.orderStatus;
  }

  if (raw.trackingNumber !== undefined) {
    if (typeof raw.trackingNumber !== "string") {
      return { ok: false, error: "trackingNumber must be a string" };
    }
    const trimmed = raw.trackingNumber.trim();
    value.trackingNumber = trimmed || undefined;
  }

  if (raw.carrier !== undefined) {
    if (typeof raw.carrier !== "string") {
      return { ok: false, error: "carrier must be a string" };
    }
    const trimmed = raw.carrier.trim();
    value.carrier = trimmed || undefined;
  }

  if (raw.estimatedDelivery !== undefined) {
    if (typeof raw.estimatedDelivery !== "string") {
      return { ok: false, error: "estimatedDelivery must be a date string" };
    }
    const d = new Date(raw.estimatedDelivery);
    if (isNaN(d.getTime())) {
      return { ok: false, error: "estimatedDelivery must be a valid date" };
    }
    value.estimatedDelivery = d;
  }

  return { ok: true, value };
}

/** GET /api/orders — the user's past orders (checked-out cart entries). */
ordersRouter.get("/orders", async (req, res) => {
  const owner = ownedByUser(req.userId!);
  const orders = await CartEntry.find({
    status: "checked_out",
    ...owner,
  })
    .sort({ capturedAt: -1, createdAt: -1 })
    .lean();
  res.json({ orders });
});

/** GET /api/orders/:id — a single order's details. */
ordersRouter.get("/orders/:id", async (req, res) => {
  const order = await CartEntry.findById(req.params.id).lean();
  if (!order) {
    res.status(404).json({ error: "order not found" });
    return;
  }
  if (!isOwnedBy(order, req.userId!)) {
    res.status(403).json({ error: "not your order" });
    return;
  }
  if (order.status !== "checked_out") {
    res.status(409).json({ error: "entry is not an order" });
    return;
  }
  res.json({ order });
});

/**
 * PATCH /api/orders/:id — update order status / tracking.
 * Body: { orderStatus?, trackingNumber?, carrier?, estimatedDelivery? }
 */
ordersRouter.patch("/orders/:id", async (req, res) => {
  const order = await CartEntry.findById(req.params.id);
  if (!order) {
    res.status(404).json({ error: "order not found" });
    return;
  }
  if (!isOwnedBy(order, req.userId!)) {
    res.status(403).json({ error: "not your order" });
    return;
  }
  if (order.status !== "checked_out") {
    res.status(409).json({ error: "entry is not an order" });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const validation = validateOrderUpdate(body);
  if (!validation.ok) {
    res.status(400).json({ error: validation.error });
    return;
  }
  const { orderStatus, trackingNumber, carrier, estimatedDelivery } = validation.value;

  if (orderStatus) order.orderStatus = orderStatus as CartEntryDoc["orderStatus"];
  if (trackingNumber !== undefined) order.trackingNumber = trackingNumber;
  if (carrier !== undefined) order.carrier = carrier;
  if (estimatedDelivery !== undefined) order.estimatedDelivery = estimatedDelivery;

  await order.save();

  await HistoryEntry.create({
    item: order.watchItem,
    itemTitle: order.itemTitle,
    action: "Order updated",
    detail: `${order.itemTitle} — ${order.orderStatus}${
      order.trackingNumber ? ` · tracking ${order.trackingNumber}` : ""
    }`,
    kind: "info",
    owner: order.owner,
  });
  await log(
    "info",
    `order updated: ${order.itemTitle} — ${order.orderStatus}`,
    order.owner,
  );
  res.json({ order });
});

/** DELETE /api/orders/:id — remove an order record. */
ordersRouter.delete("/orders/:id", async (req, res) => {
  const order = await CartEntry.findById(req.params.id);
  if (!order) {
    res.status(404).json({ error: "order not found" });
    return;
  }
  if (!isOwnedBy(order, req.userId!)) {
    res.status(403).json({ error: "not your order" });
    return;
  }
  if (order.status !== "checked_out") {
    res.status(409).json({ error: "entry is not an order" });
    return;
  }

  await order.deleteOne();
  await log("info", `order removed: ${order.itemTitle}`, order.owner);
  res.json({ ok: true });
});
