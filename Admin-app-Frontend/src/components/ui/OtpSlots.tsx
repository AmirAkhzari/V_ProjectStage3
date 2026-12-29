import { useState, type MutableRefObject } from "react";
import { toFaDigits } from "@/lib/format";
import { cn } from "@/lib/utils";

type OtpSlotsProps = {
  digits: string[];
  refs: MutableRefObject<(HTMLInputElement | null)[]>;
  onDigit: (index: number, value: string) => void;
  onBackspace: (index: number) => void;
  error?: boolean;
  loading?: boolean;
};

export default function OtpSlots({ digits, refs, onDigit, onBackspace, error, loading }: OtpSlotsProps) {
  const [focused, setFocused] = useState(0);

  return (
    <div
      className={cn("flex justify-between gap-2.5", error && "otp-slots-error")}
      dir="ltr"
      role="group"
      aria-label="کد تایید"
      aria-busy={loading || undefined}
    >
      {digits.map((digit, index) => {
        const filled = Boolean(digit) && !loading;
        const active = focused === index && !filled && !loading;
        return (
          <label
            key={index}
            className={cn(
              "relative block h-[72px] min-w-0 flex-1 cursor-text rounded-[16px]",
              error && "ring-2 ring-destructive/60",
            )}
            onPointerDown={() => {
              if (!loading) refs.current[index]?.focus();
            }}
          >
            <input
              id={`admin-otp-slot-${index + 1}`}
              name={`admin-otp-slot-${index + 1}`}
              ref={(el) => {
                refs.current[index] = el;
              }}
              value={digit}
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={digits.length}
              autoComplete={index === 0 ? "one-time-code" : "off"}
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label={`رقم ${index + 1}`}
              disabled={loading}
              onChange={(event) => onDigit(index, event.target.value)}
              onFocus={() => setFocused(index)}
              onKeyDown={(event) => {
                if (event.key === "Backspace" && !digits[index] && index > 0) {
                  event.preventDefault();
                  onBackspace(index);
                }
              }}
              className="absolute inset-0 z-10 size-full cursor-text bg-transparent text-center text-[22px] font-bold text-transparent caret-transparent outline-none disabled:cursor-wait"
            />
            {filled ? (
              <span className="otp-digit pointer-events-none absolute inset-0 flex items-center justify-center rounded-[16px] border-2 border-royal bg-fill text-[24px] font-extrabold text-foreground">
                {toFaDigits(digit)}
              </span>
            ) : (
              <span
                className={cn(
                  "otp-skel pointer-events-none absolute inset-0 rounded-[16px] border bg-fill",
                  active ? "border-2 border-royal bg-card" : "border-border",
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
