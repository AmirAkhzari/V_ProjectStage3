import { Ban, Check, Clock, Hourglass, Navigation, Package, TriangleAlert, UserX } from "lucide-react";
import { STOP_STATE_META, type PillTone, type StopUiState } from "@/lib/deliveryStatus";
import { cn } from "@/lib/utils";

const TONES: Record<PillTone, string> = {
  solid: "bg-cta text-white",
  neutral: "border border-separator bg-fill text-accent",
  muted: "bg-surface-2 text-label-secondary border border-separator",
  danger: "bg-error/10 text-error border border-error/20",
};

const ICONS: Record<StopUiState, typeof Check> = {
  next: Navigation,
  ready: Package,
  not_dispatched: Clock,
  awaiting: Hourglass,
  done: Check,
  rejected: TriangleAlert,
  cancelled: Ban,
  reassigned: UserX,
};

export default function StatusPill({
  state,
  className,
  inverted,
}: {
  state: StopUiState;
  className?: string;
  inverted?: boolean;
}) {
  const meta = STOP_STATE_META[state];
  const Icon = ICONS[state];
  return (
    <span
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold whitespace-nowrap",
        inverted && meta.tone === "solid"
          ? "bg-cta text-white"
          : inverted
            ? "bg-white/15 text-white"
            : TONES[meta.tone],
        className,
      )}
    >
      <Icon className="size-3.5" aria-hidden />
      {meta.label}
    </span>
  );
}
