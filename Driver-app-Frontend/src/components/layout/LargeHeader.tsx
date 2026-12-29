import type { ReactNode } from "react";

/** Section header inside main container for tab root screens. */
export default function LargeHeader({
  title,
  subtitle,
  trailing,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <header className="flex shrink-0 items-end justify-between gap-3 pt-1 pb-4">
      <div className="min-w-0">
        {subtitle ? <div className="mb-1 text-[13px] font-medium text-label-secondary">{subtitle}</div> : null}
        <h1 className="truncate text-[26px] leading-9 font-extrabold tracking-tight text-foreground md:text-[32px]">
          {title}
        </h1>
      </div>
      {trailing ? <div className="flex shrink-0 items-center gap-2">{trailing}</div> : null}
    </header>
  );
}
