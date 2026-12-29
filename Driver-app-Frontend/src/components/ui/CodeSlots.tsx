import { useState, type RefObject } from "react";
import { toFaDigits } from "@/lib/format";
import { cn } from "@/lib/utils";

type Props = {
  digits: string[];
  refs: RefObject<(HTMLInputElement | null)[]>;
  onDigit: (index: number, value: string) => void;
  onBackspace: (index: number) => void;
  error?: boolean;
  disabled?: boolean;
};

/** Segmented numeric input matching Client App ice-blue slots with deep navy/royal active ring. */
export default function CodeSlots({ digits, refs, onDigit, onBackspace, error, disabled }: Props) {
  const [focused, setFocused] = useState(0);
  return (
    <div
      className={cn("flex justify-between gap-2.5", error && "otp-slots-error")}
      dir="ltr"
      role="group"
      aria-label="کد تحویل"
      aria-busy={disabled || undefined}
    >
      {digits.map((digit, index) => {
        const filled = Boolean(digit);
        const active = focused === index && !filled && !disabled;
        return (
          <label
            key={index}
            className={cn(
              "relative block h-[68px] min-w-0 flex-1 cursor-text rounded-[16px] transition-shadow sm:h-[74px]",
              error && "ring-2 ring-error/70",
            )}
            onPointerDown={() => {
              if (!disabled) refs.current?.[index]?.focus();
            }}
          >
            <input
              id={`code-slot-${index + 1}`}
              name={`code-slot-${index + 1}`}
              ref={(el) => {
                if (refs.current) refs.current[index] = el;
              }}
              value={digit}
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={digits.length}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label={`رقم ${index + 1}`}
              disabled={disabled}
              onChange={(e) => onDigit(index, e.target.value)}
              onFocus={() => setFocused(index)}
              onKeyDown={(e) => {
                if (e.key === "Backspace" && !digits[index] && index > 0) {
                  e.preventDefault();
                  onBackspace(index);
                }
              }}
              className="absolute inset-0 z-10 size-full cursor-text bg-transparent text-center text-transparent caret-transparent outline-none disabled:cursor-wait"
            />
            {filled ? (
              <span className="otp-digit pointer-events-none absolute inset-0 flex items-center justify-center rounded-[16px] border-2 border-accent bg-fill text-[28px] font-extrabold text-foreground">
                {toFaDigits(digit)}
              </span>
            ) : (
              <span
                className={cn(
                  "otp-skel pointer-events-none absolute inset-0 rounded-[16px] border bg-fill",
                  active ? "border-2 border-accent bg-card" : "border-separator",
                )}
                style={{ animationDelay: `${index * 140}ms` }}
                data-active={active ? "true" : "false"}
                aria-hidden
              />
            )}
          </label>
        );
      })}
    </div>
  );
}
