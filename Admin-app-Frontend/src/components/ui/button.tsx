import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 rounded-full text-[13px] font-semibold whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground shadow-[0_3px_12px_rgb(59_130_246/0.25)] hover:bg-cta-hover",
        navy: "bg-hero text-white hover:bg-navy-elevated",
        secondary: "border border-border bg-fill text-royal hover:bg-fill-secondary",
        ghost: "bg-transparent text-foreground hover:bg-fill",
        outline: "border border-border bg-card text-foreground hover:bg-fill",
        destructive: "bg-destructive text-white hover:opacity-90",
        "destructive-soft": "border border-destructive/20 bg-destructive/10 text-destructive hover:bg-destructive/15",
        link: "h-auto p-0 text-royal underline-offset-4 hover:underline",
      },
      size: {
        sm: "h-8 px-3.5 text-[12px]",
        md: "h-10 px-4.5",
        lg: "h-[52px] rounded-[16px] px-5 text-[15px]",
        icon: "size-9",
        "icon-sm": "size-8",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  },
);

type ButtonProps = React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    loading?: boolean;
  };

function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  if (asChild) {
    return (
      <Slot.Root className={cn(buttonVariants({ variant, size, className }))} {...props}>
        {children}
      </Slot.Root>
    );
  }
  return (
    <button className={cn(buttonVariants({ variant, size, className }))} disabled={disabled || loading} {...props}>
      {loading ? <Loader2 className="animate-spin" /> : null}
      {children}
    </button>
  );
}

export { Button, buttonVariants };
export type { ButtonProps };
