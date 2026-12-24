/**
 * 7-day price forecast — turns the short-term trend badge into a projection.
 * Fits a least-squares line over daily average prices and projects the line
 * HORIZON_DAYS ahead of the newest day.
 */

export type ForecastAdvice = "buy" | "wait" | "hold" | "insufficient";

export interface Forecast {
  advice: ForecastAdvice;
  /** Expected price 7 days after the newest point (2 decimals). */
  projectedPrice: number;
  /** Projected change vs the newest price, in % (1 decimal). */
  changePct: number;
}

export const NO_FORECAST: Forecast = {
  advice: "insufficient",
  projectedPrice: 0,
  changePct: 0,
};

export interface PriceSample {
  at: Date | number;
  price: number;
}

// shortcut: daily averages and 4 days of history are the least that gives a
// readable slope; move to hourly buckets if short-lived drops need a forecast
const MIN_POINTS = 4;
const HORIZON_DAYS = 7;
// a projected change inside ±2% is noise, not a signal
const DEAD_BAND_PCT = 2;
const DAY_MS = 86_400_000;

/**
 * "Buy now or wait" advice from observed price samples (any order).
 *
 * buy  — the line points up: buying now beats paying the projected price.
 * wait — the line points down: waiting may save money.
 * hold — the projected change stays inside the dead band.
 */
export function forecastFor(samples: readonly PriceSample[]): Forecast {
  const pts = samples
    .map((s) => ({
      t: (s.at instanceof Date ? s.at.getTime() : s.at) / DAY_MS,
      price: s.price,
    }))
    .filter(
      (p) => Number.isFinite(p.t) && Number.isFinite(p.price) && p.price > 0,
    )
    .sort((a, b) => a.t - b.t);
  if (pts.length < MIN_POINTS) return NO_FORECAST;

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  if (last.t <= first.t) return NO_FORECAST; // all samples in one day: no slope

  // least squares y = a + b*x, x in days since the first sample
  const n = pts.length;
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p.t - first.t;
    sy += p.price;
  }
  const meanX = sx / n;
  const meanY = sy / n;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    const dx = p.t - first.t - meanX;
    num += dx * (p.price - meanY);
    den += dx * dx;
  }
  if (den <= 0) return NO_FORECAST;
  const slope = num / den; // price per day

  const projected = Math.max(0, last.price + slope * HORIZON_DAYS);
  const changePct =
    Math.round(((projected - last.price) / last.price) * 1000) / 10;

  const advice: ForecastAdvice =
    changePct <= -DEAD_BAND_PCT
      ? "wait"
      : changePct >= DEAD_BAND_PCT
        ? "buy"
        : "hold";
  return {
    advice,
    projectedPrice: Math.round(projected * 100) / 100,
    changePct,
  };
}
