"use client";

import { useState } from "react";

/**
 * Product thumbnail with an emoji fallback. A missing or broken image URL
 * degrades to the item's emoji instead of an empty box.
 */
export function ItemThumb({
  image,
  emoji,
  size = 32,
}: {
  image?: string | null;
  emoji: string;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);

  if (!image || failed) {
    return (
      <span
        aria-hidden
        className="shrink-0 leading-none"
        style={{ fontSize: Math.round(size * 0.5) }}
      >
        {emoji}
      </span>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element -- arbitrary retailer hosts, not a fixed remotePatterns set
    <img
      src={image}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="shrink-0 rounded-md border border-panel-border object-cover"
    />
  );
}
