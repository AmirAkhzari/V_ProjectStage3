import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import Button from "@/components/ui/Button";
import BackHeader from "@/components/layout/BackHeader";
import { toFaNum } from "@/lib/format";
import { api } from "@/services/client";
import type { Order, OrderStatus } from "@/types";
import { useAppStore } from "@/store/useAppStore";
import EmptyState from "@/components/ui/EmptyState";
import { IlluOrders, IlluSuccess } from "@/components/illustrations";
import StatusBadge from "@/components/ui/StatusBadge";
import ProductImage from "@/components/ui/ProductImage";
import Spinner from "@/components/ui/Spinner";

export default function OrdersPage() {
  const navigate = useNavigate();
  const orders = useAppStore((s) => s.orders);
  const refresh = useAppStore((s) => s.refreshOrders);
  const [tab, setTab] = useState<OrderStatus>("current");
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const filtered = orders.filter((o) => o.status === tab);
  const tabs: { key: OrderStatus; label: string }[] = [
    { key: "current", label: "جاری" },
    { key: "delivered", label: "تحویل شده" },
    { key: "cancelled", label: "لغو شده" },
  ];

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-page" dir="rtl">
      <div className="bg-card border-b border-border/70">
        <BackHeader title="سفارش‌ها" onBack={() => navigate("/")} />
        <div className="max-w-4xl mx-auto px-4 py-3 flex gap-2">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`px-5 py-2 rounded-[999px] text-[14px] font-medium transition-colors ${
                tab === t.key
                  ? "bg-[#1e40af] text-white"
                  : "bg-fill text-text-primary hover:bg-[#dbeafe]"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="max-w-4xl mx-auto p-4 md:p-8">
          {filtered.length === 0 && (
            <EmptyState
              icon={<IlluOrders />}
              title="هنوز سفارشی ثبت نکردی!"
              body={
                tab === "current"
                  ? "سفارش فعالی وجود ندارد"
                  : tab === "delivered"
                    ? "هنوز سفارشی تحویل نگرفته‌اید"
                    : "هیچ سفارشی لغو نشده"
              }
            />
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {filtered.map((o) => (
              <button
                key={o.id}
                type="button"
                onClick={() => navigate(`/orders/${o.id}`)}
                className="w-full uber-card-content border border-border/70 p-5 text-right hover:uber-elev-1 transition-shadow"
              >
                <div className="flex justify-between items-start mb-3">
                  <span className="font-mono font-bold text-[15px]">{o.number}</span>
                  <StatusBadge status={o.status} />
                </div>
                <div className="flex justify-between text-[14px]">
                  <span className="font-bold">{toFaNum(o.total)} تومان</span>
                  <span className="text-text-secondary">
                    {o.deliveryDate} · {toFaNum(o.items.length)} قلم
                  </span>
                </div>
                <div className="text-[12px] text-text-secondary mt-2 truncate">{o.distributorName}</div>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function OrderDetailPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [order, setOrder] = useState<Order | null>(null);
  useEffect(() => {
    if (id) void api.getOrder(id).then(setOrder);
  }, [id]);
  if (!order) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-text-secondary bg-page">
        <Spinner className="text-accent" />
        در حال بارگذاری سفارش...
      </div>
    );
  }
  const confirmed = params.get("confirmed") === "1";
  const steps =
    order.status === "cancelled" ? ["ثبت شد", "لغو شد"] : ["ثبت شد", "آماده‌سازی", "ارسال", "تحویل"];
  const active = order.status === "delivered" ? 3 : order.status === "cancelled" ? 1 : 1;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      <BackHeader title={confirmed ? "سفارش ثبت شد" : "جزئیات سفارش"} />
      <div className="max-w-3xl mx-auto p-4 md:p-8 space-y-4">
        {confirmed && (
          <div className="uber-card-dark p-6 text-center">
            <div className="flex justify-center">
              <IlluSuccess />
            </div>
            <div className="uber-display-md text-[24px] text-white mt-2">
              سفارش شما ثبت شد!
            </div>
            <p className="text-[13px] text-[#afafaf] mt-1">
              سفارش نمایشی است؛ پیامک واقعی ارسال نمی‌شود
            </p>
          </div>
        )}
        <div className="uber-card-soft p-5 flex justify-between gap-2">
          {steps.map((s, i) => (
            <div key={s} className="flex-1 text-center">
              <div
                className={`mx-auto mb-1.5 size-3 rounded-full ${
                  i <= active ? "bg-ink" : "bg-border"
                }`}
              />
              <div
                className={`text-[12px] ${
                  i <= active ? "font-bold text-text-primary" : "text-text-secondary"
                }`}
              >
                {s}
              </div>
            </div>
          ))}
        </div>
        <div className="uber-card-content border border-border/70 p-5 flex flex-col gap-3">
          <Row k="شماره سفارش" v={order.number} />
          <Row
            k="وضعیت"
            v={
              order.status === "current"
                ? "جاری"
                : order.status === "delivered"
                  ? "تحویل شده"
                  : "لغو شده"
            }
          />
          <Row k="جمع کل" v={`${toFaNum(order.total)} تومان`} />
          <Row k="تاریخ تحویل" v={order.deliveryDate} />
          <Row k="آدرس" v={order.addressLabel} />
        </div>
        <div className="uber-card-content border border-border/70 p-5 divide-y divide-border/60">
          {order.items.map((i) => (
            <div key={i.id} className="flex items-center gap-3 py-2.5">
              <ProductImage src={i.img} alt={i.name} className="size-12 rounded-[8px] bg-surface-gray p-1" />
              <div className="flex-1 min-w-0 text-[13px] font-medium line-clamp-1">
                {i.name} × {toFaNum(i.qty)} کارتن
              </div>
              <span className="text-[13px] font-bold">{toFaNum(i.price * i.qty)}</span>
            </div>
          ))}
        </div>
        <Button onClick={() => navigate("/")}>بازگشت به صفحه اصلی</Button>
      </div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3 text-[13px] py-1 border-b border-border/50 last:border-0">
      <span className="text-text-secondary shrink-0">{k}</span>
      <span className="font-medium text-text-primary text-left">{v}</span>
    </div>
  );
}
