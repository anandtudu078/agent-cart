import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { WatchItem } from "../models/index.js";
import { watchItemsRouter } from "./watch-items.js";

// The route is mounted behind requireAuth in the app; here a stub middleware
// stands in for the session cookie so the stream can be tested end to end.
const userId = new mongoose.Types.ObjectId();

let mongo: MongoMemoryServer;
let server: Server;
let baseUrl: string;

before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: "agentcart-stream-test" });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.userId = String(userId);
    next();
  });
  app.use("/api", watchItemsRouter);

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await mongoose.disconnect();
  await mongo.stop();
});

/** Read one SSE `data:` frame from the response body. */
async function frameReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  return async (): Promise<{ items: { title: string; price: number }[] }> => {
    for (;;) {
      const split = buffer.indexOf("\n\n");
      if (split >= 0) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const dataLine = frame
          .split("\n")
          .find((line) => line.startsWith("data: "));
        if (dataLine) return JSON.parse(dataLine.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, "stream closed before a frame arrived");
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

test(
  "SSE stream pushes the list when a watched row changes",
  { timeout: 60_000 },
  async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/watch-items/stream`, {
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(
      res.headers.get("content-type") ?? "",
      /text\/event-stream/,
    );

    const nextFrame = await frameReader(res.body!);

    // the initial frame is this user's (empty) list
    const initial = await nextFrame();
    assert.deepEqual(initial.items, []);

    const created = await WatchItem.create({
      title: "Test headphones",
      retailer: "TestMart",
      price: 100,
      targetPrice: 80,
      owner: userId,
    });

    // the change stream (or the poll fallback on standalone Mongo) pushes it
    const added = await nextFrame();
    const row = added.items.find((item) => item.title === "Test headphones");
    assert.ok(row, "new watch item appears in the pushed list");
    assert.equal(row.price, 100);

    await WatchItem.updateOne({ _id: created._id }, { $set: { price: 79 } });
    const changed = await nextFrame();
    assert.equal(
      changed.items.find((item) => item.title === "Test headphones")?.price,
      79,
    );

    controller.abort();
  },
);
