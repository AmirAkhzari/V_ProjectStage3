import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export default function EmptyState({
  icon,
  title,
  body,
  action,
  className,
}: {
  icon: ReactNode;
  title: string;
  body?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center px-6 py-12 text-center", className)}>
      <div className="mb-4 flex size-16 items-center justify-center rounded-full border border-separator bg-fill text-accent [&_svg]:size-7">
        {icon}
      </div>
      <div className="text-[17px] font-bold text-foreground">{title}</div>
      {body ? <p className="mt-1.5 max-w-sm text-[14px] leading-6 text-label-secondary">{body}</p> : null}
      {action ? <div className="mt-5 w-full max-w-xs">{action}</div> : null}
    </div>
  );
}
