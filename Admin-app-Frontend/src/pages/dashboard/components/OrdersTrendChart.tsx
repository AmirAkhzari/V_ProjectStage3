import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatCompactToman, toFaNum } from "@/lib/format";
import { formatJalaliShort } from "@/lib/jalali";
import type { DashboardStats } from "@/types";

type Point = DashboardStats["trend"][number];

function ChartTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload: Point }> }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <div className="rounded-xl bg-hero px-3.5 py-2.5 text-[12px] text-white shadow-[var(--shadow-elev-2)]" dir="rtl">
      <div className="font-bold">{formatJalaliShort(p.date)}</div>
      <div className="mt-1 text-white/80">
        {toFaNum(p.orders)} سفارش · {formatCompactToman(p.gmv)} تومان
      </div>
    </div>
  );
}

export default function OrdersTrendChart({ data }: { data: Point[] }) {
  return (
    <div dir="ltr" className="size-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 10, right: 8, left: 8, bottom: 0 }}>
          <defs>
            <linearGradient id="gmvFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--brand-blue)" stopOpacity={0.28} />
              <stop offset="100%" stopColor="var(--brand-blue)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--color-border)" strokeDasharray="3 3" />
          <XAxis
            dataKey="date"
            tickFormatter={(v: string) => formatJalaliShort(v)}
            tick={{
              fontSize: 11,
              fill: "var(--color-label-secondary)",
              fontFamily: "inherit",
            }}
            axisLine={false}
            tickLine={false}
            interval={4}
            padding={{ right: 8 }}
            reversed
          />
          <YAxis
            orientation="right"
            tickFormatter={(v: number) => formatCompactToman(v)}
            tick={{
              fontSize: 11,
              fill: "var(--color-label-secondary)",
              fontFamily: "inherit",
            }}
            axisLine={false}
            tickLine={false}
            tickMargin={6}
            width={72}
          />
          <Tooltip content={<ChartTooltip />} cursor={{ stroke: "var(--brand-royal)", strokeOpacity: 0.35 }} />
          <Area
            type="monotone"
            dataKey="gmv"
            stroke="var(--brand-royal)"
            strokeWidth={2.5}
            fill="url(#gmvFill)"
            dot={false}
            activeDot={{ r: 5, fill: "var(--brand-blue)", stroke: "#ffffff", strokeWidth: 2 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
