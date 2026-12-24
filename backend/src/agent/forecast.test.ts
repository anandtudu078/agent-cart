import { test } from "node:test";
import assert from "node:assert/strict";

import {
  forecastFor,
  NO_FORECAST,
  type PriceSample,
} from "./forecast.js";

/** One sample per day starting 2026-01-01. */
function days(prices: number[]): PriceSample[] {
  return prices.map((price, i) => ({
    at: new Date(Date.UTC(2026, 0, 1 + i)),
    price,
  }));
}

test("forecastFor: too little history is insufficient", () => {
  assert.deepEqual(forecastFor([]), NO_FORECAST);
  assert.equal(forecastFor(days([10, 9, 8])).advice, "insufficient");
  // unusable prices don't count as history
  assert.equal(
    forecastFor(days([10, Number.NaN, 9, 8])).advice,
    "insufficient",
  );
  assert.equal(forecastFor(days([0, 10, 9, 8])).advice, "insufficient");
  // samples inside one day give no daily slope
  assert.equal(
    forecastFor(
      [10, 9, 8, 7].map((price) => ({ at: Date.UTC(2026, 0, 1), price })),
    ).advice,
    "insufficient",
  );
});

test("forecastFor: falling line says wait with the projected price", () => {
  const forecast = forecastFor(days([100, 98, 96, 94, 92, 90]));
  assert.equal(forecast.advice, "wait");
  assert.equal(forecast.projectedPrice, 76);
  assert.equal(forecast.changePct, -15.6);
});

test("forecastFor: rising line says buy with the projected price", () => {
  const forecast = forecastFor(days([90, 92, 94, 96, 98, 100]));
  assert.equal(forecast.advice, "buy");
  assert.equal(forecast.projectedPrice, 114);
  assert.equal(forecast.changePct, 14);
});

test("forecastFor: inside the ±2% dead band it says hold", () => {
  const forecast = forecastFor(days([100, 100, 100, 100, 100]));
  assert.equal(forecast.advice, "hold");
  assert.equal(forecast.projectedPrice, 100);
  assert.equal(forecast.changePct, 0);
});

test("forecastFor: samples in any order and Date inputs agree", () => {
  const ordered = forecastFor(days([100, 98, 96, 94]));
  const shuffled = forecastFor([
    { at: Date.UTC(2026, 0, 4), price: 94 },
    { at: Date.UTC(2026, 0, 2), price: 98 },
    { at: new Date(Date.UTC(2026, 0, 1)), price: 100 },
    { at: Date.UTC(2026, 0, 3), price: 96 },
  ]);
  assert.deepEqual(shuffled, ordered);
});
