import type { ReactNode } from "react";
import { Inbox } from "lucide-react";
import { cn } from "@/lib/utils";

export default function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2.5 py-14 text-center", className)}>
      <span className="flex size-14 items-center justify-center rounded-full border border-border bg-fill text-royal [&_svg]:size-6">
        {icon ?? <Inbox />}
      </span>
      <p className="text-[15px] font-bold text-foreground">{title}</p>
      {description ? <p className="max-w-xs text-[12px] leading-6 text-label-secondary">{description}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
