import { IconMoon, IconSun } from "@/components/icons";
import { useAppStore } from "@/store/useAppStore";

export default function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const dark = theme === "dark";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label="حالت تیره"
      onClick={() => setTheme(dark ? "light" : "dark")}
      className={
        compact
          ? "min-w-11 min-h-11 rounded-[999px] bg-fill text-ink flex items-center justify-center hover:bg-[#e2e2e2]"
          : `relative w-[52px] h-[30px] rounded-[999px] transition-colors ${
              dark ? "bg-ink border border-white/30" : "bg-fill border border-border"
            }`
      }
    >
      {compact ? (
        dark ? <IconSun size={18} /> : <IconMoon size={18} />
      ) : (
        <span
          className={`absolute top-[2px] size-[24px] rounded-[999px] transition-[inset-inline-start] ${
            dark ? "start-[2px] bg-white" : "start-[24px] bg-black"
          }`}
        />
      )}
    </button>
  );
}
