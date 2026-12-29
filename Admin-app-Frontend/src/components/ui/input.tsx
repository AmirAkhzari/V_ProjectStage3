import * as React from "react";
import { cn } from "@/lib/utils";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-10 w-full min-w-0 rounded-[14px] border border-border bg-input px-3.5 text-[14px] text-foreground transition-colors outline-none file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-label-tertiary focus:border-royal focus:bg-card focus-visible:ring-2 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-24 w-full rounded-[14px] border border-border bg-input px-3.5 py-2.5 text-[14px] leading-6 text-foreground transition-colors outline-none placeholder:text-label-tertiary focus:border-royal focus:bg-card focus-visible:ring-2 focus-visible:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Input, Textarea };
