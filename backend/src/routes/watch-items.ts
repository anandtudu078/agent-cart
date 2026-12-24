import { Router } from "express";
import mongoose from "mongoose";
import { WatchItem, PricePoint } from "../models/index.js";
import { isOwnedBy, ownedByUser } from "../middleware/auth.js";
import { resolveProduct } from "../agent/fetch-price.js";
import { isPublicHttpUrl } from "../agent/url-guard.js";
import { trendFor, INSUFFICIENT, type Trend } from "../agent/trend.js";
import { priceRangeFrom, type PriceRange } from "../agent/range.js";
import {
  forecastFor,
  NO_FORECAST,
  type Forecast,
} from "../agent/forecast.js";
import { bestOffer } from "../agent/cycle.js";
import type { PriceSample } from "../agent/forecast.js";
import { parseCsv } from "../csv.js";

export const watchItemsRouter = Router();

const STATUSES = ["watching", "drop", "paused"] as const;

// field caps — one place for every length rule, checked before anything is
// written (the body limit is 1MB; nothing legitimate needs more than this)
const MAX_TITLE = 500;
const MAX_RETAILER = 100;
const MAX_EMOJI = 16;

export interface WatchInput {
  title: string;
  retailer?: string;
  price?: number;
  targetPrice: number;
  emoji?: string;
  url?: string;
  image?: string;
  pollIntervalSec?: number;
}

/**
 * Validate the create-watch-item body.
 *
 * Every field is type-checked before it is touched: a payload like
 * `{"title": {"$ne": ""}}` must come back as a 400, never as a thrown
 * `body.title.trim is not a function` (500). The product URL is also
 * checked as a public http(s) host here, so an internal address can't be
 * saved in the first place — the fetcher re-checks it on every request.
 */
export function parseWatchInput(
  body: unknown,
): { ok: true; value: WatchInput } | { ok: false; error: string } {
  const raw = (body ?? {}) as Record<string, unknown>;

  if (typeof raw.title !== "string" || !raw.title.trim()) {
    return { ok: false, error: "title is required" };
  }
  if (raw.title.trim().length > MAX_TITLE) {
    return { ok: false, error: `title must be at most ${MAX_TITLE} characters` };
  }

  if (
    typeof raw.targetPrice !== "number" ||
    !Number.isFinite(raw.targetPrice) ||
    raw.targetPrice < 0
  ) {
    return { ok: false, error: "targetPrice must be a non-negative number" };
  }

  if (raw.retailer !== undefined) {
    if (
      typeof raw.retailer !== "string" ||
      raw.retailer.trim().length > MAX_RETAILER
    ) {
      return {
        ok: false,
        error: `retailer must be a string of at most ${MAX_RETAILER} characters`,
      };
    }
  }

  if (raw.price !== undefined) {
    if (
      typeof raw.price !== "number" ||
      !Number.isFinite(raw.price) ||
      raw.price < 0
    ) {
      return { ok: false, error: "price must be a non-negative number" };
    }
  }

  let emoji: string | undefined;
  if (raw.emoji !== undefined && raw.emoji !== null) {
    if (typeof raw.emoji !== "string" || raw.emoji.length > MAX_EMOJI) {
      return {
        ok: false,
        error: `emoji must be a string of at most ${MAX_EMOJI} characters`,
      };
    }
    emoji = raw.emoji;
  }

  let url: string | undefined;
  if (raw.url !== undefined && raw.url !== null) {
    if (typeof raw.url !== "string") {
      return { ok: false, error: "url must be a string" };
    }
    const trimmed = raw.url.trim();
    if (trimmed && !isPublicHttpUrl(trimmed)) {
      return { ok: false, error: "url must be a public http(s) URL" };
    }
    url = trimmed || undefined;
  }

  let image: string | undefined;
  if (raw.image !== undefined && raw.image !== null) {
    if (typeof raw.image !== "string") {
      return { ok: false, error: "image must be a string" };
    }
    // optional metadata: a non-public or relative image is dropped rather
    // than failing the whole watch because a page's og:image was odd
    const trimmedImage = raw.image.trim();
    image = trimmedImage && isPublicHttpUrl(trimmedImage) ? trimmedImage : undefined;
  }

  let pollIntervalSec: number | undefined;
  if (raw.pollIntervalSec !== undefined && raw.pollIntervalSec !== null) {
    if (
      typeof raw.pollIntervalSec !== "number" ||
      !Number.isFinite(raw.pollIntervalSec)
    ) {
      return { ok: false, error: "pollIntervalSec must be a number" };
    }
    // same 5s..86400s window the PATCH route and the scheduler enforce
    pollIntervalSec = Math.min(86_400, Math.max(5, Math.trunc(raw.pollIntervalSec)));
  }

  return {
    ok: true,
    value: {
      title: raw.title.trim(),
      retailer: raw.retailer ? raw.retailer.trim() : undefined,
      price: typeof raw.price === "number" ? raw.price : undefined,
      targetPrice: raw.targetPrice,
      emoji,
      url,
      image,
      pollIntervalSec,
    },
  };
}

// points per item fed to the trend signal — 60 is plenty for the half-split
// and keeps the aggregation bounded no matter how long an item has run
const TREND_POINTS = 60;

// forecast fits a line over daily averages from the last two weeks
const FORECAST_WINDOW_DAYS = 14;

interface HistorySignals {
  trend: Trend;
  range: PriceRange | null;
  forecast: Forecast;
}

/**
 * Two aggregations over price_points → trend + observed range + 7-day
 * forecast per item, so the watchlist gets its badges without an N+1 query
 * per row. The trend looks at the newest TREND_POINTS scans; the range covers
 * every retained point, so a low from last month still counts; the forecast
 * uses daily average prices from the last FORECAST_WINDOW_DAYS days.
 * `$topN` and `$dateTrunc` need MongoDB 5.2+ (local mongo:7 / Atlas are fine).
 */
async function historyByItem(
  ids: readonly unknown[],
): Promise<Map<string, HistorySignals>> {
  const map = new Map<string, HistorySignals>();
  if (ids.length === 0) return map;

  const since = new Date(Date.now() - FORECAST_WINDOW_DAYS * 86_400_000);
  const [rows, dailyRows] = await Promise.all([
    PricePoint.aggregate<{
      _id: unknown;
      prices: number[];
      low: number;
      high: number;
      count: number;
    }>([
      // unusable points must not drag the all-time low to 0
      { $match: { item: { $in: ids }, price: { $gt: 0 } } },
      {
        $group: {
          _id: "$item",
          // newest first from $topN; trendFor wants oldest first
          prices: {
            $topN: { n: TREND_POINTS, output: "$price", sortBy: { at: -1 } },
          },
          // all retained points, not just the trend window
          low: { $min: "$price" },
          high: { $max: "$price" },
          count: { $sum: 1 },
        },
      },
    ]),
    // one average per item per day keeps the forecast series small no matter
    // how often the item is polled
    PricePoint.aggregate<{ _id: unknown; days: PriceSample[] }>([
      {
        $match: {
          item: { $in: ids },
          price: { $gt: 0 },
          at: { $gte: since },
        },
      },
      {
        $group: {
          _id: {
            item: "$item",
            day: { $dateTrunc: { date: "$at", unit: "day" } },
          },
          price: { $avg: "$price" },
        },
      },
      { $sort: { "_id.day": 1 } },
      {
        $group: {
          _id: "$_id.item",
          days: { $push: { at: "$_id.day", price: "$price" } },
        },
      },
    ]),
  ]);
  for (const row of rows) {
    const prices = row.prices.reverse(); // oldest first, for both helpers
    const current = prices[prices.length - 1] ?? 0;
    map.set(String(row._id), {
      trend: trendFor(prices),
      range: priceRangeFrom(
        { low: row.low, high: row.high, points: row.count },
        current,
      ),
      forecast: NO_FORECAST,
    });
  }
  for (const row of dailyRows) {
    const signal = map.get(String(row._id));
    if (signal) signal.forecast = forecastFor(row.days);
  }
  return map;
}

/** GET /api/watch-items — full watchlist, newest first. Each item carries a
 * `trend` verdict (`rising | falling | flat | insufficient`) from its own
 * price history. */
// one product, at most this many retailers — enough to compare while keeping
// a single scan cycle cheap (shortcut: raise alongside a fetch pool)
const MAX_OFFERS = 5;

interface OfferInput {
  retailer: string;
  url?: string;
  price: number;
}

/**
 * Validate the `offers` array of POST/PATCH /api/watch-items.
 * Returns `{ offers }` on success, `{ error }` on a bad payload, and
 * `{ offers: undefined }` when the client sent no offers at all.
 */
function parseOffers(raw: unknown): { offers?: OfferInput[]; error?: string } {
  if (raw === undefined || raw === null) return { offers: undefined };
  if (!Array.isArray(raw)) return { error: "offers must be an array" };
  if (raw.length === 0) return { error: "offers must not be empty" };
  if (raw.length > MAX_OFFERS) {
    return { error: `offers must have at most ${MAX_OFFERS} retailers` };
  }

  const offers: OfferInput[] = [];
  for (const rawOffer of raw as Record<string, unknown>[]) {
    const retailer =
      typeof rawOffer?.retailer === "string" ? rawOffer.retailer.trim() : "";
    const price = rawOffer?.price;
    const url = typeof rawOffer?.url === "string" ? rawOffer.url.trim() : "";
    if (!retailer) return { error: "every offer needs a retailer" };
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
      return { error: `price for ${retailer} must be a number` };
    }
    offers.push({ retailer, price, url: url || undefined });
  }
  return { offers };
}

/**
 * The user's watchlist with trend + range attached — shared by the plain GET
 * and the SSE stream so both render identical rows. Read-only: nothing is
 * persisted here (the stream re-reads on every change).
 */
async function loadWatchlist(userId: string) {
  const items = await WatchItem.find(ownedByUser(userId))
    .sort({ createdAt: -1 })
    .lean();
  const signals = await historyByItem(items.map((item) => item._id));
  return items.map((item) => {
    const signal = signals.get(String(item._id));
    return {
      ...item,
      // older rows predate offers[]; lean() does not apply schema defaults
      offers: item.offers ?? [],
      trend: signal?.trend ?? INSUFFICIENT,
      range: signal?.range ?? null,
      forecast: signal?.forecast ?? NO_FORECAST,
    };
  });
}

/** GET /api/watch-items — full watchlist, newest first. Each item carries its
 * `trend` verdict and `range` (observed low/high) from its own price history. */
watchItemsRouter.get("/watch-items", async (req, res) => {
  // read-only on purpose: trend/range are derived from price_points on every
  // request (see README's data model). Writing them back here used to bump
  // every row's updatedAt — including shared demo rows — which churned the DB
  // and, once the SSE stream watched updatedAt, fired spurious pushes.
  res.json({ items: await loadWatchlist(req.userId!) });
});

// shortcut: one global cap on open watchlist streams — same guard the
// activity feed uses so one client can't hold unbounded connections
const MAX_STREAMS = 100;
// fallback cadence when change streams are unavailable (standalone Mongo);
// change streams push immediately on Atlas / any replica set
const STREAM_POLL_MS = 3_000;
let openStreams = 0;

/** Cheap change token: row count + newest updatedAt for this user. */
async function watchlistSignature(userId: string): Promise<string> {
  // aggregation $match bypasses Mongoose casting, so build the ObjectId here
  const owner = new mongoose.Types.ObjectId(userId);
  const [row] = await WatchItem.aggregate<{ latest: Date | null; count: number }>([
    { $match: { $or: [{ owner }, { owner: null }] } },
    { $group: { _id: null, latest: { $max: "$updatedAt" }, count: { $sum: 1 } } },
  ]);
  return `${row?.latest?.getTime() ?? 0}:${row?.count ?? 0}`;
}

/**
 * Follow this user's rows over a change stream. Returns null when the
 * deployment has no change streams (standalone Mongo), so the caller polls.
 * A delete carries no document and any delete may be one of ours, so deletes
 * always wake the stream — harmless, the list is reloaded anyway.
 */
function watchWatchItemChanges(
  userId: string,
  onChange: () => void,
): ReturnType<typeof WatchItem.watch> | null {
  const owner = new mongoose.Types.ObjectId(userId);
  try {
    const stream = WatchItem.watch(
      [
        {
          $match: {
            $or: [
              { "fullDocument.owner": owner },
              { "fullDocument.owner": null },
              { operationType: "delete" },
            ],
          },
        },
      ],
      { fullDocument: "updateLookup" },
    );
    stream.on("change", onChange);
    return stream;
  } catch {
    return null;
  }
}

/**
 * GET /api/watch-items/stream — SSE feed of the user's watchlist. Pushes the
 * full list whenever any row changes (agent cycle, manual edit, bulk action),
 * so the dashboard stays current without client-side polling.
 */
watchItemsRouter.get("/watch-items/stream", async (req, res) => {
  if (openStreams >= MAX_STREAMS) {
    res.status(503).json({ error: "too many open watchlist streams" });
    return;
  }
  openStreams += 1;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const userId = req.userId!;
  let lastSignature = "";
  let closed = false;
  let busy = false;
  // a change that lands while a push is in flight must not be dropped —
  // re-check once the current push finishes
  let pending = false;

  const sendIfChanged = async () => {
    if (closed) return;
    if (busy) {
      pending = true;
      return;
    }
    busy = true;
    try {
      do {
        pending = false;
        const signature = await watchlistSignature(userId);
        if (signature === lastSignature) continue;
        lastSignature = signature;
        const items = await loadWatchlist(userId);
        if (!closed) res.write(`data: ${JSON.stringify({ items })}\n\n`);
      } while (pending && !closed);
    } catch (err) {
      console.error(
        "[watchlist] stream poll failed:",
        err instanceof Error ? err.message : err,
      );
    } finally {
      busy = false;
    }
  };

  let changes: ReturnType<typeof WatchItem.watch> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const startPolling = () => {
    if (pollTimer) return;
    pollTimer = setInterval(() => void sendIfChanged(), STREAM_POLL_MS);
    pollTimer.unref();
  };

  // subscribe before the first read so a change in between is not missed
  changes = watchWatchItemChanges(userId, () => void sendIfChanged());
  if (changes) {
    // standalone Mongo rejects change streams asynchronously — fall back to
    // polling instead of leaving the stream silent
    changes.on("error", (err) => {
      console.error(
        "[watchlist] change stream unavailable, polling instead:",
        err instanceof Error ? err.message : err,
      );
      void changes?.close().catch(() => {});
      changes = null;
      startPolling();
    });
  } else {
    startPolling();
  }

  // then push the current list immediately
  await sendIfChanged();

  req.on("close", () => {
    closed = true;
    if (pollTimer) clearInterval(pollTimer);
    if (changes) void changes.close().catch(() => {});
    openStreams -= 1;
  });
});

// header names accepted on import; the export's own columns round-trip
const IMPORT_COLUMNS: Record<string, string> = {
  title: "title",
  retailer: "retailer",
  price: "price",
  target_price: "target_price",
  target: "target_price",
  url: "url",
  status: "status",
  auto_buy: "auto_buy",
  autobuy: "auto_buy",
};

// shortcut: one import carries at most this many rows — add a streaming
// upload when bulk lists outgrow a single JSON body
const MAX_IMPORT_ROWS = 500;

function boolCell(value: string): boolean | undefined {
  const text = value.trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(text)) return true;
  if (["0", "false", "no", "n"].includes(text)) return false;
  return undefined;
}

export interface ImportItem {
  title: string;
  retailer: string;
  price: number;
  targetPrice: number;
  url?: string;
  status: (typeof STATUSES)[number];
  autoBuy: boolean;
}

export type ImportOutcome =
  | { ok: false; error: string }
  | { ok: true; items: ImportItem[]; skipped: { row: number; error: string }[] };

/**
 * Parse CSV text into watch items. Pure (no DB) so the row rules can be tested
 * on their own.
 *
 * The header row needs at least `title` and `target_price` (or `target`);
 * `retailer`, `price`, `url`, `status`, and `auto_buy` are read when present —
 * the same column names `GET /api/export/watchlist` writes, so an export can
 * be imported back. Invalid rows are skipped and listed by file line number,
 * never guessed.
 */
export function parseImportCsv(csv: string): ImportOutcome {
  const rows = parseCsv(csv);
  if (rows.length === 0) return { ok: false, error: "csv text is empty" };

  const columns = new Map<string, number>();
  rows[0]!.forEach((heading, index) => {
    const name = IMPORT_COLUMNS[heading.trim().toLowerCase()];
    if (name && !columns.has(name)) columns.set(name, index);
  });
  if (!columns.has("title") || !columns.has("target_price")) {
    return {
      ok: false,
      error: "csv needs a header row with at least title and target_price",
    };
  }

  const dataRows = rows.slice(1);
  if (dataRows.length === 0) {
    return { ok: false, error: "csv has no data rows" };
  }
  if (dataRows.length > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      error: `csv must have at most ${MAX_IMPORT_ROWS} data rows`,
    };
  }

  const items: ImportItem[] = [];
  const skipped: { row: number; error: string }[] = [];

  for (let i = 0; i < dataRows.length; i++) {
    const line = i + 2; // 1-based file line; the header is line 1
    const cells = dataRows[i]!;
    const cell = (name: string) => {
      const index = columns.get(name);
      return index === undefined ? "" : (cells[index] ?? "").trim();
    };

    const targetRaw = cell("target_price");
    if (targetRaw === "") {
      skipped.push({ row: line, error: "target_price is required" });
      continue;
    }
    const priceRaw = cell("price");
    if (priceRaw === "") {
      skipped.push({ row: line, error: "price is required" });
      continue;
    }
    const retailer = cell("retailer");
    if (!retailer) {
      skipped.push({ row: line, error: "retailer is required" });
      continue;
    }

    const parsed = parseWatchInput({
      title: cell("title"),
      retailer,
      price: Number(priceRaw),
      targetPrice: Number(targetRaw),
      url: cell("url") || undefined,
    });
    if (!parsed.ok) {
      skipped.push({ row: line, error: parsed.error });
      continue;
    }

    const statusRaw = cell("status").toLowerCase();
    if (statusRaw && !STATUSES.includes(statusRaw as (typeof STATUSES)[number])) {
      skipped.push({
        row: line,
        error: `status must be one of ${STATUSES.join(", ")}`,
      });
      continue;
    }

    const autoBuyRaw = cell("auto_buy");
    const autoBuy = autoBuyRaw === "" ? false : boolCell(autoBuyRaw);
    if (autoBuy === undefined) {
      skipped.push({ row: line, error: "auto_buy must be true or false" });
      continue;
    }

    items.push({
      title: parsed.value.title,
      retailer,
      price: parsed.value.price!,
      targetPrice: parsed.value.targetPrice,
      url: parsed.value.url,
      status: (statusRaw || "watching") as (typeof STATUSES)[number],
      autoBuy,
    });
  }

  return { ok: true, items, skipped };
}

/**
 * POST /api/watch-items/import — create watch items from CSV text.
 * Body: `{ csv: string }`. See `parseImportCsv` for the column rules. Every
 * created row is owned by the caller; the CSV cannot set the owner.
 */
watchItemsRouter.post("/watch-items/import", async (req, res) => {
  const body = (req.body ?? {}) as { csv?: unknown };
  if (typeof body.csv !== "string" || !body.csv.trim()) {
    res.status(400).json({ error: "csv text is required" });
    return;
  }

  const parsed = parseImportCsv(body.csv);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  const created = parsed.items.length
    ? await WatchItem.create(
        parsed.items.map((item) => ({ ...item, owner: req.userId! })),
      )
    : [];
  res.status(201).json({ imported: created.length, skipped: parsed.skipped });
});

/**
 * POST /api/watch-items/resolve — read title/price/retailer off a product
 * page so the add form can be filled from a pasted URL. No row is written.
 */
watchItemsRouter.post("/watch-items/resolve", async (req, res) => {
  const body = (req.body ?? {}) as { url?: unknown };
  const url = typeof body.url === "string" ? body.url.trim() : "";
  if (!url) {
    res.status(400).json({ error: "url is required" });
    return;
  }

  const result = await resolveProduct(url);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  // nothing found is still a valid answer — the form keeps what the user typed
  if (!result.meta.title && result.meta.price === null) {
    res.status(422).json({ error: "no product title or price found in that page" });
    return;
  }
  res.json({ url, ...result.meta });
});

/** GET /api/watch-items/:id/series — price points for the chart, oldest first.
 * Query: ?limit=1..500 (newest N, returned in chronological order)
 */
watchItemsRouter.get("/watch-items/:id/series", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: "invalid id" });
    return;
  }
  const item = await WatchItem.findById(req.params.id);
  if (!item) {
    res.status(404).json({ error: "watch item not found" });
    return;
  }
  if (!isOwnedBy(item, req.userId!)) {
    res.status(403).json({ error: "not your item" });
    return;
  }

  const rawLimit = Number(req.query.limit);
  // reject operator payloads like ?limit[$ne]=x instead of ignoring them
  if (req.query.limit !== undefined && !Number.isFinite(rawLimit)) {
    res.status(400).json({ error: "limit must be a number" });
    return;
  }
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500)
    : 300;

  // newest N first, then flipped so the chart reads left-to-right in time
  const rows = await PricePoint.find({ item: item._id })
    .sort({ at: -1 })
    .limit(limit)
    .lean();
  rows.reverse();
  res.json({
    points: rows.map((row) => ({
      at: row.at.toISOString(),
      price: row.price,
      source: row.source,
    })),
  });
});

/** POST /api/watch-items — start watching a product. */
watchItemsRouter.post("/watch-items", async (req, res) => {
  const parsed = parseWatchInput(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  const { offers, error } = parseOffers((req.body ?? {}).offers);
  if (error) {
    res.status(400).json({ error });
    return;
  }

  // with offers the headline mirrors the cheapest one, so the client only has
  // to send a retailer/price when it is a single-retailer row
  const value = parsed.value;
  const winner = offers ? bestOffer(offers) : null;
  const retailer = winner ? winner.retailer : value.retailer;
  const price = winner ? winner.price : value.price;
  if (!retailer) {
    res.status(400).json({ error: "retailer is required" });
    return;
  }
  if (typeof price !== "number") {
    res.status(400).json({ error: "price must be a number" });
    return;
  }

  const item = await WatchItem.create({
    title: value.title,
    retailer,
    price,
    targetPrice: value.targetPrice,
    emoji: value.emoji,
    url: winner?.url ?? value.url,
    image: value.image,
    pollIntervalSec: value.pollIntervalSec,
    offers,
    owner: req.userId,
  });
  res.status(201).json({ item });
});

/** PATCH /api/watch-items/bulk — update multiple watch items at once.
 * Body: { ids: string[], patch: { status?: WatchStatus } }
 * Returns array of ok booleans in the same order as ids.
 *
 * Registered before PATCH /watch-items/:id on purpose: Express matches in
 * order, so otherwise "bulk" would be read as an :id and fail as an invalid
 * ObjectId.
 */
watchItemsRouter.patch("/watch-items/bulk", async (req, res) => {
  const { ids, patch } = req.body as {
    ids: string[];
    patch: {
      status?: (typeof STATUSES)[number];
      targetPrice?: number;
      autoBuy?: boolean;
      pollIntervalSec?: number;
    };
  };

  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ error: "ids array is required" });
    return;
  }
  if (!patch) {
    res.status(400).json({ error: "patch object is required" });
    return;
  }

  // Validate status if provided
  if (patch.status && !STATUSES.includes(patch.status as (typeof STATUSES)[number])) {
    res.status(400).json({ error: `status must be one of ${STATUSES.join(", ")}` });
    return;
  }

  // Find all items, validate ownership
  const objectIds = ids.map((id) => new mongoose.Types.ObjectId(id));
  // hydrated docs (no .lean()) — the bulk update below calls item.save()
  const items = await WatchItem.find({
    _id: { $in: objectIds },
    owner: req.userId,
  });

  // Map by id for quick lookup
  const itemMap = new Map(
    items.map((item) => [item._id.toString(), item])
  );

  // Process each id, mark missing/unauthorized as failed
  const results = await Promise.all(
    ids.map(async (id) => {
      const item = itemMap.get(id);

      if (!item) {
        // Item not found or not owned - return false
        return false;
      }

      // Apply patches
      if (patch.status !== undefined) item.status = patch.status;
      if (patch.targetPrice !== undefined) item.targetPrice = patch.targetPrice;
      if (patch.autoBuy !== undefined) item.autoBuy = patch.autoBuy;
      if (patch.pollIntervalSec !== undefined) {
        if (
          typeof patch.pollIntervalSec === "number" &&
          Number.isFinite(patch.pollIntervalSec)
        ) {
          item.pollIntervalSec = Math.min(
            86_400,
            Math.max(5, Math.trunc(patch.pollIntervalSec)),
          );
        }
      }

      item.lastCheckedAt = new Date();
      await item.save();

      return true;
    }),
  );

  res.json({ results });
});

/** DELETE /api/watch-items/bulk — stop watching multiple items at once.
 * Body: { ids: string[] }
 * Returns array of ok booleans in the same order as ids.
 *
 * Registered before DELETE /watch-items/:id for the same reason as above.
 */
watchItemsRouter.delete("/watch-items/bulk", async (req, res) => {
  const { ids } = req.body as { ids: string[] };

  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ error: "ids array is required" });
    return;
  }

  const objectIds = ids.map((id) => new mongoose.Types.ObjectId(id));

  // Find items owned by user (hydrated, so item.deleteOne() works below)
  const items = await WatchItem.find({
    _id: { $in: objectIds },
    owner: req.userId,
  });

  const itemMap = new Map(
    items.map((item) => [item._id.toString(), item])
  );

  // Delete items that belong to user, track which ids were found
  const results = await Promise.all(
    ids.map(async (id) => {
      const item = itemMap.get(id);

      if (!item) {
        // Item not found or not owned
        return false;
      }

      await item.deleteOne();
      // drop the chart data with it — otherwise points linger until the TTL
      await PricePoint.deleteMany({ item: item._id });

      return true;
    }),
  );

  res.json({ results });
});

/** PATCH /api/watch-items/:id — update price, target, status, or autoBuy. */
watchItemsRouter.patch("/watch-items/:id", async (req, res) => {
  const body = (req.body ?? {}) as {
    price?: number;
    targetPrice?: number;
    status?: string;
    deltaPct?: number;
    autoBuy?: boolean;
    pollIntervalSec?: number;
    offers?: unknown;
  };

  const { offers, error } = parseOffers(body.offers);
  if (error) {
    res.status(400).json({ error });
    return;
  }

  if (body.status && !STATUSES.includes(body.status as (typeof STATUSES)[number])) {
    res.status(400).json({ error: `status must be one of ${STATUSES.join(", ")}` });
    return;
  }
  // a known field carrying the wrong type is a bad request, not a silent
  // no-op — {"price": {"$ne": 1}} must not answer 200 as if it landed
  for (const key of ["price", "targetPrice", "deltaPct"] as const) {
    const val = body[key];
    if (val !== undefined && typeof val !== "number") {
      res.status(400).json({ error: `${key} must be a number` });
      return;
    }
  }
  if (body.autoBuy !== undefined && typeof body.autoBuy !== "boolean") {
    res.status(400).json({ error: "autoBuy must be a boolean" });
    return;
  }
  if (body.pollIntervalSec !== undefined) {
    if (
      typeof body.pollIntervalSec !== "number" ||
      !Number.isFinite(body.pollIntervalSec)
    ) {
      res.status(400).json({ error: "pollIntervalSec must be a number" });
      return;
    }
    // clamp to the same 5s..86400s window the agent scheduler enforces
    body.pollIntervalSec = Math.min(
      86_400,
      Math.max(5, Math.trunc(body.pollIntervalSec)),
    );
  }

  const item = await WatchItem.findById(req.params.id);
  if (!item) {
    res.status(404).json({ error: "watch item not found" });
    return;
  }
  if (!isOwnedBy(item, req.userId!)) {
    res.status(403).json({ error: "not your item" });
    return;
  }

  if (typeof body.price === "number") item.price = body.price;
  if (typeof body.targetPrice === "number") item.targetPrice = body.targetPrice;
  if (typeof body.deltaPct === "number") item.deltaPct = body.deltaPct;
  if (body.status) item.status = body.status as (typeof STATUSES)[number];
  if (body.autoBuy !== undefined) item.autoBuy = body.autoBuy;
  if (typeof body.pollIntervalSec === "number") item.pollIntervalSec = body.pollIntervalSec;
  if (offers) {
    // replacing the offers re-picks the headline the same way POST does
    const winner = bestOffer(offers);
    item.offers = offers as typeof item.offers;
    if (winner) {
      item.retailer = winner.retailer;
      item.price = winner.price;
      if (winner.url) item.url = winner.url;
    }
  }
  item.lastCheckedAt = new Date();
  await item.save();
  res.json({ item });
});

/** DELETE /api/watch-items/:id — stop watching. */
watchItemsRouter.delete("/watch-items/:id", async (req, res) => {
  const item = await WatchItem.findById(req.params.id);
  if (!item) {
    res.status(404).json({ error: "watch item not found" });
    return;
  }
  if (!isOwnedBy(item, req.userId!)) {
    res.status(403).json({ error: "not your item" });
    return;
  }
  await item.deleteOne();
  // drop the chart data with it — otherwise points linger until the TTL
  await PricePoint.deleteMany({ item: item._id });
  res.json({ ok: true });
});

