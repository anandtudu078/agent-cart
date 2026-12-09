import { Router } from "express";
import type { Types } from "mongoose";
import paypal from "@paypal/checkout-server-sdk";
import { env } from "../config/env.js";
import {
  createEntryOrder,
  entryTotal,
  paypalClient,
  round2,
} from "../paypal-order.js";
import {
  ActivityEvent,
  CartEntry,
  HistoryEntry,
  WatchItem,
} from "../models/index.js";
import { isOwnedBy, ownedByUser } from "../middleware/auth.js";
import { bestCoupon, couponDiscount, findCoupon, listCoupons } from "../coupons.js";
import {
  isBlockHash,
  nanoConfigured,
  quoteXno,
  verifySendBlock,
  xnoRate,
} from "../nano.js";

// default import (not named): Node's CJS/ESM interop can't see the nested
// `orders` export of this untyped package — order creation itself lives in
// ../paypal-order.ts so the scan cycle can pre-create one at reserve time
const { orders } = paypal;

export const cartRouter = Router();

async function log(
  level: "info" | "ok" | "warn" | "buy",
  message: string,
  alert = false,
  /** null/undefined = visible to every signed-in user. */
  owner?: Types.ObjectId | string | null,
): Promise<void> {
  await ActivityEvent.create({
    level,
    message,
    source: "cart",
    alert,
    owner,
  });
}

/** GET /api/coupons — codes the agent knows, optionally for one retailer. */
cartRouter.get("/coupons", (req, res) => {
  const retailer = req.query.retailer;
  if (retailer !== undefined && typeof retailer !== "string") {
    res.status(400).json({ error: "retailer must be a single string value" });
    return;
  }
  res.json({ coupons: listCoupons(retailer) });
});

/**
 * GET /api/cart — reserved items + subtotal/discount/total, plus the `held`
 * queue of auto-buys the guardrails stopped. Held rows are not committed
 * money, so they stay out of the totals.
 */
cartRouter.get("/cart", async (req, res) => {
  const owner = ownedByUser(req.userId!);
  const [entries, held] = await Promise.all([
    CartEntry.find({ status: "reserved", ...owner })
      .sort({ createdAt: -1 })
      .lean(),
    // live holds only — the TTL sweep may lag behind the 24h deadline
    CartEntry.find({ status: "held", holdExpiresAt: { $gt: new Date() }, ...owner })
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const subtotal = entries.reduce((sum, entry) => sum + entry.price, 0);
  const discount = entries.reduce(
    (sum, entry) => sum + (entry.couponDiscount ?? 0),
    0,
  );
  res.json({
    entries,
    held,
    subtotal: round2(subtotal),
    discount: round2(discount),
    total: round2(subtotal - discount),
  });
});

/**
 * POST /api/cart/:id/approve — turn a held auto-buy into a real reservation.
 *
 * The guardrails only constrain the agent: a human approving the exact price
 * they were shown is not an autonomous purchase, so this deliberately skips
 * the confirm/cap check (the cart's manual reserve button does the same).
 */
cartRouter.post("/cart/:id/approve", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (entry.status !== "held") {
    res.status(409).json({ error: "entry is not waiting for approval" });
    return;
  }
  if (entry.holdExpiresAt && entry.holdExpiresAt.getTime() <= Date.now()) {
    res.status(409).json({
      error:
        "this held buy expired — the frozen price is stale; re-check the item and let the agent hold it again",
    });
    return;
  }
  const reserved = await CartEntry.findOne({
    watchItem: entry.watchItem,
    status: "reserved",
    owner: req.userId,
    _id: { $ne: entry._id },
  });
  if (reserved) {
    res.status(409).json({ error: "item is already reserved in the cart" });
    return;
  }

  const reason = entry.holdReason;
  entry.status = "reserved";
  entry.holdReason = undefined;
  entry.holdExpiresAt = undefined;
  await entry.save();
  await HistoryEntry.create({
    item: entry.watchItem,
    itemTitle: entry.itemTitle,
    action: "Auto-buy approved",
    detail: `Approved by hand at $${entry.price.toFixed(2)} from ${entry.retailer}${
      reason ? ` (was held: ${reason})` : ""
    } — review and check out`,
    kind: "buy",
    owner: entry.owner,
  });
  await log(
    "buy",
    `auto-buy approved: ${entry.itemTitle} — $${entry.price.toFixed(2)} at ${entry.retailer}`,
    false,
    entry.owner,
  );
  res.json({ entry });
});

/** POST /api/cart/:id/coupon — apply `{code}` to a reserved entry. */
cartRouter.post("/cart/:id/coupon", async (req, res) => {
  const body = (req.body ?? {}) as { code?: string };
  if (typeof body.code !== "string" || !body.code.trim()) {
    res.status(400).json({ error: "code is required" });
    return;
  }
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (entry.status !== "reserved") {
    res.status(409).json({ error: "entry is no longer reserved" });
    return;
  }

  const coupon = findCoupon(body.code, entry.retailer);
  if (!coupon) {
    res.status(404).json({
      error: `“${body.code.trim()}” is not a valid code for ${entry.retailer}`,
    });
    return;
  }

  const discount = couponDiscount(coupon, entry.price);
  entry.couponCode = coupon.code;
  entry.couponDiscount = discount;
  await entry.save();
  await HistoryEntry.create({
    item: entry.watchItem,
    itemTitle: entry.itemTitle,
    action: "Coupon applied",
    detail: `${coupon.code} saved $${discount.toFixed(2)} at ${entry.retailer} ($${entry.price.toFixed(2)} → $${(entry.price - discount).toFixed(2)})`,
    kind: "buy",
    owner: entry.owner,
  });
  await log(
    "ok",
    `coupon applied: ${coupon.code} on ${entry.itemTitle} — $${discount.toFixed(2)} off at ${entry.retailer}`,
    false,
    entry.owner,
  );
  res.json({ entry, discount });
});

/** DELETE /api/cart/:id/coupon — drop the applied code. */
cartRouter.delete("/cart/:id/coupon", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (!entry.couponCode) {
    res.status(409).json({ error: "no coupon on this entry" });
    return;
  }

  await log(
    "info",
    `coupon removed: ${entry.couponCode} on ${entry.itemTitle}`,
    false,
    entry.owner,
  );
  entry.couponCode = undefined;
  entry.couponDiscount = 0;
  await entry.save();
  res.json({ entry });
});

/** POST /api/cart — reserve a watch item in the cart. */
cartRouter.post("/cart", async (req, res) => {
  const body = (req.body ?? {}) as { watchItemId?: string };
  if (!body.watchItemId) {
    res.status(400).json({ error: "watchItemId is required" });
    return;
  }

  const item = await WatchItem.findById(body.watchItemId);
  if (!item) {
    res.status(404).json({ error: "watch item not found" });
    return;
  }
  if (!isOwnedBy(item, req.userId!)) {
    res.status(403).json({ error: "not your item" });
    return;
  }
  const existing = await CartEntry.findOne({
    watchItem: item._id,
    status: "reserved",
    // ownerless demo items are shared — one user's reservation must not
    // block another user from reserving the same shared row
    owner: req.userId,
  });
  if (existing) {
    res.status(409).json({ error: "item is already in the cart" });
    return;
  }

  // best code for this retailer, priced at the reserved (frozen) price
  const coupon = bestCoupon(item.retailer, item.price);
  const discount = coupon ? couponDiscount(coupon, item.price) : 0;
  const entry = await CartEntry.create({
    watchItem: item._id,
    itemTitle: item.title,
    retailer: item.retailer,
    emoji: item.emoji,
    image: item.image,
    price: item.price,
    currency: item.currency,
    couponCode: coupon?.code,
    couponDiscount: discount,
    owner: req.userId,
  });
  await HistoryEntry.create({
    item: item._id,
    itemTitle: item.title,
    action: "Cart held",
    detail: `Reserved at $${item.price.toFixed(2)} from ${item.retailer} before checkout`,
    kind: "buy",
    owner: entry.owner,
  });
  await log(
    "buy",
    `cart held: ${item.title} — $${item.price.toFixed(2)} at ${item.retailer}`,
    false,
    entry.owner,
  );
  if (coupon) {
    await HistoryEntry.create({
      item: item._id,
      itemTitle: item.title,
      action: "Coupon applied",
      detail: `${coupon.code} saved $${discount.toFixed(2)} at ${item.retailer} — applied automatically on reserve ($${item.price.toFixed(2)} → $${(item.price - discount).toFixed(2)})`,
      kind: "buy",
      owner: entry.owner,
    });
    await log(
      "ok",
      `coupon applied: ${coupon.code} on ${item.title} — $${discount.toFixed(2)} off at ${item.retailer}`,
      false,
      entry.owner,
    );
  }
  res.status(201).json({ entry });
});

/** DELETE /api/cart/:id — release a reserved item. */
cartRouter.delete("/cart/:id", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  const wasHeld = entry.status === "held";
  await entry.deleteOne();
  await log(
    "info",
    `${wasHeld ? "held buy dismissed" : "cart released"}: ${entry.itemTitle}`,
    false,
    entry.owner,
  );
  res.json({ ok: true });
});

/** POST /api/cart/:id/checkout — create a PayPal order for the entry. */
cartRouter.post("/cart/:id/checkout", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (entry.status !== "reserved") {
    res.status(409).json({ error: "entry is no longer reserved" });
    return;
  }

  try {
    // one code path for both the manual route and the auto-buy reserve
    const order = await createEntryOrder(entry);
    if (!order.ok) {
      if (order.reason === "not_configured") {
        res.status(501).json({ error: order.error });
        return;
      }
      await log("warn", `checkout failed: ${order.error}`, false, entry.owner);
      res.status(502).json({
        error: `PayPal order creation failed: ${order.error}`,
      });
      return;
    }
    await log(
      "buy",
      `checkout started: ${entry.itemTitle} — PayPal order ${order.orderId}`,
      false,
      entry.owner,
    );
    res.json({
      orderId: order.orderId,
      status: order.status,
      approvalUrl: order.approvalUrl,
    });
  } catch (err) {
    // createEntryOrder reports its own failures — this is a last resort
    await log(
      "warn",
      `checkout failed: ${err instanceof Error ? err.message : String(err)}`,
      false,
      entry.owner,
    );
    res.status(502).json({
      // PayPal's own message can carry request details — never send it to a
      // client in production; the activity log keeps the real reason
      error:
        env.nodeEnv === "production"
          ? "PayPal order creation failed"
          : `PayPal order creation failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
});

/** POST /api/cart/:id/capture — capture an approved PayPal order. */
cartRouter.post("/cart/:id/capture", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (!entry.paypalOrderId) {
    res.status(409).json({ error: "no PayPal order to capture — run checkout first" });
    return;
  }

  const client = paypalClient();
  if (!client) {
    res.status(501).json({ error: "PayPal is not configured" });
    return;
  }

  try {
    const request = new orders.OrdersCaptureRequest(entry.paypalOrderId);
    request.requestBody({});
    const response = await client.execute<{ id: string; status: string }>(
      request,
    );

    entry.status = "checked_out";
    entry.capturedAt = new Date();
    entry.orderedAt = entry.orderedAt ?? new Date();
    entry.orderStatus = "ordered";
    await entry.save();
    await HistoryEntry.create({
      item: entry.watchItem,
      itemTitle: entry.itemTitle,
      action: "Order captured",
      detail: `PayPal capture ${response.result.status} — $${entryTotal(entry).toFixed(2)} at ${entry.retailer}${entry.couponCode ? ` with ${entry.couponCode}` : ""}`,
      kind: "buy",
      owner: entry.owner,
    });
  await log(
    "ok",
    `order captured: ${entry.itemTitle} — $${entryTotal(entry).toFixed(2)} (${response.result.status})`,
    false,
    entry.owner,
  );
    res.json({ orderId: response.result.id, status: response.result.status });
  } catch (err) {
    await log(
      "warn",
      `capture failed: ${err instanceof Error ? err.message : String(err)}`,
      false,
      entry.owner,
    );
    res.status(502).json({
      // PayPal's own message can carry request details — never send it to a
      // client in production; the activity log keeps the real reason
      error:
        env.nodeEnv === "production"
          ? "PayPal capture failed"
          : `PayPal capture failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
});

/**
 * How long a Nano quote stays valid: long enough to send from a wallet,
 * short enough to bound how far the XNO rate can drift against it.
 */
const NANO_QUOTE_TTL_MS = 5 * 60_000;

/**
 * POST /api/cart/:id/nano-quote — freeze the exact XNO amount for this entry.
 * Reads the live rate (CoinGecko, 60s cache, XNO_USD_RATE fallback) and
 * stores the quote on the entry so verification later compares against the
 * number the buyer was shown, not a recomputed one.
 */
cartRouter.post("/cart/:id/nano-quote", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (entry.status !== "reserved") {
    res.status(409).json({ error: "entry is no longer reserved" });
    return;
  }
  if (!nanoConfigured()) {
    res.status(501).json({
      error:
        "Nano settlement is not configured — set NANO_ADDRESS to the seller's nano_ account",
    });
    return;
  }
  // the rate feed is USD-only; quoting any other currency would silently
  // apply a second conversion the buyer never saw
  if (entry.currency !== "USD") {
    res.status(409).json({
      error: `Nano quotes cover USD totals only — this entry is ${entry.currency}`,
    });
    return;
  }

  const rate = await xnoRate();
  if (rate === null) {
    res.status(503).json({
      error: "no XNO rate available — set XNO_USD_RATE or retry when the price feed responds",
    });
    return;
  }

  const total = entryTotal(entry);
  const quote = quoteXno(total, rate);
  if (!quote) {
    res.status(400).json({
      error: `total $${total.toFixed(2)} is too small to quote in XNO at 8 decimals`,
    });
    return;
  }

  const expiresAt = new Date(Date.now() + NANO_QUOTE_TTL_MS);
  entry.nanoQuotedXno = quote.xno;
  entry.nanoAmountRaw = quote.raw.toString();
  entry.nanoRate = rate;
  entry.nanoQuoteExpiresAt = expiresAt;
  entry.nanoAddress = env.nano.address.trim();
  entry.nanoBlockHash = undefined;
  await entry.save();
  await HistoryEntry.create({
    item: entry.watchItem,
    itemTitle: entry.itemTitle,
    action: "Nano quote issued",
    detail: `${quote.xno} XNO (rate $${rate.toFixed(4)}/XNO) for $${total.toFixed(2)} at ${entry.retailer} — expires in ${NANO_QUOTE_TTL_MS / 60_000} min`,
    kind: "buy",
    owner: entry.owner,
  });
  await log(
    "info",
    `nano quote: ${entry.itemTitle} — ${quote.xno} XNO for $${total.toFixed(2)}`,
    false,
    entry.owner,
  );
  res.json({
    address: env.nano.address.trim(),
    amountXno: quote.xno,
    amountRaw: quote.raw.toString(),
    rate,
    totalUsd: total,
    expiresAt: expiresAt.toISOString(),
  });
});

/**
 * POST /api/cart/:id/nano-verify — confirm `{blockHash}` on the ledger and
 * check the entry out. Read-only against the chain: no wallet, no keys, no
 * custody — the buyer signs in their own wallet and we verify their send.
 */
cartRouter.post("/cart/:id/nano-verify", async (req, res) => {
  const entry = await CartEntry.findById(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "cart entry not found" });
    return;
  }
  if (!isOwnedBy(entry, req.userId!)) {
    res.status(403).json({ error: "not your cart entry" });
    return;
  }
  if (entry.status !== "reserved") {
    res.status(409).json({ error: "entry is no longer reserved" });
    return;
  }
  if (!nanoConfigured()) {
    res.status(501).json({ error: "Nano settlement is not configured" });
    return;
  }

  const body = (req.body ?? {}) as { blockHash?: unknown };
  if (!isBlockHash(body.blockHash)) {
    res.status(400).json({ error: "blockHash must be 64 hex characters" });
    return;
  }
  if (!entry.nanoAmountRaw || !entry.nanoQuoteExpiresAt) {
    res.status(409).json({ error: "no Nano quote on this entry — request one first" });
    return;
  }
  if (entry.nanoQuoteExpiresAt.getTime() <= Date.now()) {
    res.status(409).json({ error: "Nano quote expired — request a fresh one" });
    return;
  }

  const hash = body.blockHash.trim().toLowerCase();
  const check = await verifySendBlock(hash, {
    address: env.nano.address.trim(),
    amountRaw: BigInt(entry.nanoAmountRaw),
  });
  if (!check.ok) {
    // the hash was well-formed, so this is a ledger answer, not a bad request
    await log(
      "warn",
      `nano verify rejected: ${entry.itemTitle} — ${check.error}`,
      false,
      entry.owner,
    );
    res.status(422).json({ error: check.error });
    return;
  }

  entry.status = "checked_out";
  entry.capturedAt = new Date();
  entry.orderedAt = entry.orderedAt ?? new Date();
  entry.orderStatus = "ordered";
  entry.nanoBlockHash = hash;
  await entry.save();
  await HistoryEntry.create({
    item: entry.watchItem,
    itemTitle: entry.itemTitle,
    action: "Nano settled",
    detail: `send block ${hash.slice(0, 12)}… confirmed — ${entry.nanoQuotedXno} XNO paid to the seller${entry.couponCode ? ` with ${entry.couponCode}` : ""} ($${entryTotal(entry).toFixed(2)} at ${entry.retailer})`,
    kind: "buy",
    owner: entry.owner,
  });
  await log(
    "buy",
    `nano settled: ${entry.itemTitle} — ${entry.nanoQuotedXno} XNO, block ${hash.slice(0, 12)}…`,
    false,
    entry.owner,
  );
  res.json({
    status: entry.status,
    blockHash: hash,
    amountXno: entry.nanoQuotedXno,
    paidRaw: check.amountRaw.toString(),
  });
});
