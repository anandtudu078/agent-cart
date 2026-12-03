import { OrdersSection } from "@/components/dashboard/orders-section";

export default function OrdersPage() {
  return (
    <div className="flex flex-col gap-10">
      <div className="flex items-baseline gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">
          Order history
        </h1>
        <p className="font-mono text-xs text-muted">
          checked-out purchases · status · tracking
        </p>
      </div>
      <OrdersSection />
    </div>
  );
}
