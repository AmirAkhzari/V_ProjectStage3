import { Link } from "react-router-dom";
import { Bell } from "lucide-react";
import { useUnreadCount } from "@/features/queries";
import { toFaNum } from "@/lib/format";
import { cn } from "@/lib/utils";

export default function NotificationBell({ compact = false }: { compact?: boolean }) {
  const unread = useUnreadCount();
  return (
    <Link
      to="/notifications"
      aria-label={unread ? `اعلان‌ها، ${toFaNum(unread)} خوانده‌نشده` : "اعلان‌ها"}
      className={cn(
        "relative flex items-center justify-center rounded-full border border-separator bg-card text-foreground transition-colors hover:bg-fill",
        compact ? "size-9 md:size-10" : "size-11",
      )}
    >
      <Bell className={compact ? "size-4 md:size-[18px]" : "size-5"} aria-hidden />
      {unread > 0 ? (
        <span className="absolute -top-1 -left-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-error px-1 text-[11px] font-bold text-white shadow-xs">
          {toFaNum(unread)}
        </span>
      ) : null}
    </Link>
  );
}
