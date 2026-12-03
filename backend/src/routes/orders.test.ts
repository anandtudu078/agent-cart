import { test } from "node:test";
import assert from "node:assert/strict";
import { validateOrderUpdate } from "./orders.js";

test("validateOrderUpdate: empty body passes with no changes", () => {
  const result = validateOrderUpdate({});
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.orderStatus, undefined);
    assert.equal(result.value.trackingNumber, undefined);
  }
});

test("validateOrderUpdate: valid orderStatus values accepted", () => {
  for (const status of ["ordered", "shipped", "delivered", "cancelled"]) {
    const result = validateOrderUpdate({ orderStatus: status });
    assert.equal(result.ok, true, `expected ${status} to pass`);
    if (result.ok) assert.equal(result.value.orderStatus, status);
  }
});

test("validateOrderUpdate: invalid orderStatus is rejected", () => {
  const result = validateOrderUpdate({ orderStatus: "lost" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, "orderStatus must be ordered | shipped | delivered | cancelled");
  }
});

test("validateOrderUpdate: non-string orderStatus is rejected", () => {
  const result = validateOrderUpdate({ orderStatus: 123 });
  assert.equal(result.ok, false);
});

test("validateOrderUpdate: trackingNumber trimmed and empty cleared", () => {
  const result = validateOrderUpdate({ trackingNumber: "  1Z999  " });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.trackingNumber, "1Z999");

  const cleared = validateOrderUpdate({ trackingNumber: "   " });
  assert.equal(cleared.ok, true);
  if (cleared.ok) assert.equal(cleared.value.trackingNumber, undefined);
});

test("validateOrderUpdate: estimatedDelivery parsed to Date", () => {
  const result = validateOrderUpdate({ estimatedDelivery: "2026-12-10" });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.ok(result.value.estimatedDelivery instanceof Date);
    assert.equal(result.value.estimatedDelivery.getFullYear(), 2026);
  }
});

test("validateOrderUpdate: invalid date is rejected", () => {
  const result = validateOrderUpdate({ estimatedDelivery: "not-a-date" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, "estimatedDelivery must be a valid date");
  }
});

test("validateOrderUpdate: null body does not crash", () => {
  const result = validateOrderUpdate(null);
  assert.equal(result.ok, true);
});
