"use client";

import { useState } from "react";
import { Clock, Copy, Mail, MapPin, Package, ShoppingCart } from "lucide-react";
import { useOrders, type Order } from "@/lib/use-orders";

const ORDER_STATUS_DOT: Record<Order["orderStatus"], string> = {
  ordered: "bg-cyan-400",
  shipped: "bg-emerald-400",
  delivered: "bg-fuchsia-400",
  cancelled: "bg-zinc-500",
};

const ORDER_STATUS_LABEL: Record<Order["orderStatus"], string> = {
  ordered: "Ordered",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

export function OrdersSection() {
  const { orders, loading, update, remove } = useOrders();
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [trackingDraft, setTrackingDraft] = useState<string | null>(null);
  const [carrierDraft, setCarrierDraft] = useState<string | null>(null);
  const [deliveryDraft, setDeliveryDraft] = useState<string | null>(null);
  const [statusDraft, setStatusDraft] = useState<string | null>(null);

  const open = orders.find((o) => o.id === openId);

  async function runUpdate(id: string) {
    const order = orders.find((o) => o.id === id);
    if (!order) return;
    setBusyId(id);
    setNotice(null);
    const patch: {
      orderStatus?: string;
      trackingNumber?: string;
      carrier?: string;
      estimatedDelivery?: string;
    } = {};
    const status = (statusDraft ?? "").trim();
    if (status) patch.orderStatus = status;
    const tracking = (trackingDraft ?? "").trim();
    if (tracking) patch.trackingNumber = tracking;
    const carrier = (carrierDraft ?? "").trim();
    if (carrier) patch.carrier = carrier;
    const delivery = (deliveryDraft ?? "").trim();
    if (delivery) patch.estimatedDelivery = delivery;
    const error = await update(id, patch);
    setBusyId(null);
    if (error) {
      setNotice(error);
      return;
    }
    setTrackingDraft(null);
    setCarrierDraft(null);
    setDeliveryDraft(null);
    setStatusDraft(null);
    setNotice("Order updated.");
  }

  async function runRemove(id: string) {
    if (!window.confirm("Remove this order record?")) return;
    setBusyId(id);
    const error = await remove(id);
    setBusyId(null);
    if (error) {
      setNotice(error);
      return;
    }
    if (openId === id) setOpenId(null);
    setNotice("Order removed.");
  }

  function copyTracking(tracking: string) {
    void navigator.clipboard.writeText(tracking);
    setNotice("Tracking number copied.");
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-muted">
        <Clock className="h-8 w-8 animate-spin mb-2" aria-hidden />
        <p className="text-sm">loading orders…</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-10">
      <div className="flex items-baseline gap-3">
        <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          <ShoppingCart className="h-4 w-4 text-cyan-400" aria-hidden />
          Order history
        </h2>
        <span className="font-mono text-xs text-muted">
          {orders.length} order{orders.length === 1 ? "" : "s"}
        </span>
      </div>

      {notice && (
        <div className="rounded-md border border-cyan-500/40 bg-cyan-500/10 p-3 text-xs text-cyan-300">
          {notice}
        </div>
      )}

      {orders.length === 0 && (
        <div className="rounded-xl border border-panel-border bg-panel/60 p-12 text-center text-muted">
          <Package className="h-10 w-10 mx-auto mb-3 text-muted/50" aria-hidden />
          <p className="text-sm">No orders yet.</p>
          <p className="mt-1 text-xs text-muted/70">
            Checked-out purchases appear here with status and tracking.
          </p>
        </div>
      )}

      <ul className="grid gap-3">
        {orders.map((order) => (
          <li
            key={order.id}
            className="rounded-xl border border-panel-border bg-panel/60 p-4 hover:border-white/10 transition-colors group cursor-pointer"
            onClick={() => setOpenId(openId === order.id ? null : order.id)}
          >
            <div className="flex items-center justify-between gap-3 mb-2">
              <div className="flex items-center gap-3">
                <span className="flex shrink-0 items-center justify-center w-8 h-8 rounded-lg bg-white/10 text-cyan-400 font-mono text-sm">
                  {order.emoji}
                </span>
                <div>
                  <p className="text-sm font-medium text-zinc-200 truncate">
                    {order.itemTitle}
                  </p>
                  <p className="text-xs text-muted/70 truncate">
                    {order.retailer}{order.couponCode ? ` · ${order.couponCode}` : ""}
                  </p>
                </div>
              </div>
              <div className="flex items-end gap-1 font-mono text-sm">
                <span className="font-semibold text-zinc-100">
                  ${order.price.toFixed(2)}
                </span>
                {(order.couponDiscount ?? 0) > 0 && (
                  <span className="text-xs text-emerald-400">
                    −${(order.couponDiscount ?? 0).toFixed(2)}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 mb-3 text-xs">
              <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[10px] ${ORDER_STATUS_DOT[order.orderStatus]} border-current text-zinc-200`}>
                {ORDER_STATUS_LABEL[order.orderStatus]}
              </span>
              {order.orderStatus === "shipped" && order.trackingNumber && (
                <>
                  <MapPin className="h-3 w-3 text-muted" aria-hidden />
                  <span className="text-muted">{order.trackingNumber}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      copyTracking(order.trackingNumber!);
                    }}
                    className="p-1 text-muted/70 hover:text-white"
                  >
                    <Copy className="h-3 w-3" aria-hidden />
                  </button>
                </>
              )}
              {order.estimatedDelivery && (
                <>
                  <Clock className="h-3 w-3 text-muted" aria-hidden />
                  <span className="text-muted">
                    est. {new Date(order.estimatedDelivery).toLocaleDateString()}
                  </span>
                </>
              )}
            </div>

            {open && open.id === order.id && (
              <div className="rounded-lg border border-panel-border bg-[#0c0c12]/60 p-3 mt-3">
                <p className="mb-2 text-xs text-muted">Order details</p>
                <div className="grid grid-cols-2 gap-2 mb-3 text-xs">
                  <div className="flex items-center gap-1">
                    <Mail className="h-3 w-3 text-muted" aria-hidden />
                    <span className="text-muted/70">ordered</span>
                  </div>
                  <div className="text-right font-mono text-zinc-300">
                    {order.orderedAt ? new Date(order.orderedAt).toLocaleString() : "—"}
                  </div>
                  <div className="flex items-center gap-1">
                    <ShoppingCart className="h-3 w-3 text-muted" aria-hidden />
                    <span className="text-muted/70">status</span>
                  </div>
                  <div className="text-right font-mono text-zinc-300">
                    {order.status}
                  </div>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void runUpdate(order.id);
                  }}
                  className="flex flex-wrap gap-2"
                >
                  <label className="flex flex-col gap-1 text-[10px] text-muted">
                    Status
                    <select
                      value={statusDraft ?? order.orderStatus}
                      onChange={(e) => setStatusDraft(e.target.value)}
                      className="mt-1 w-full rounded-md border border-panel-border bg-[#0a0a0f] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-cyan-500/60"
                    >
                      <option value="ordered">ordered</option>
                      <option value="shipped">shipped</option>
                      <option value="delivered">delivered</option>
                      <option value="cancelled">cancelled</option>
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[10px] text-muted">
                    Tracking #
                    <input
                      type="text"
                      value={trackingDraft ?? order.trackingNumber ?? ""}
                      onChange={(e) => setTrackingDraft(e.target.value)}
                      placeholder="e.g. 1Z999…"
                      className="mt-1 w-full rounded-md border border-panel-border bg-[#0a0a0f] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-cyan-500/60"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[10px] text-muted">
                    Carrier
                    <input
                      type="text"
                      value={carrierDraft ?? order.carrier ?? ""}
                      onChange={(e) => setCarrierDraft(e.target.value)}
                      placeholder="e.g. UPS"
                      className="mt-1 w-full rounded-md border border-panel-border bg-[#0a0a0f] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-cyan-500/60"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[10px] text-muted">
                    Est. delivery
                    <input
                      type="date"
                      value={deliveryDraft ?? order.estimatedDelivery ?? ""}
                      onChange={(e) => setDeliveryDraft(e.target.value)}
                      className="mt-1 w-full rounded-md border border-panel-border bg-[#0a0a0f] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-cyan-500/60"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busyId === order.id}
                    className="rounded-md border border-cyan-500/40 px-3 py-1.5 text-[11px] text-cyan-400 transition-colors hover:bg-cyan-500/10 disabled:opacity-60"
                  >
                    {busyId === order.id ? "saving…" : "Save changes"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void runRemove(order.id)}
                    disabled={busyId === order.id}
                    className="ml-auto rounded-md border border-red-500/40 px-3 py-1.5 text-[11px] text-red-400 transition-colors hover:bg-red-500/10 disabled:opacity-60"
                  >
                    Remove
                  </button>
                </form>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}