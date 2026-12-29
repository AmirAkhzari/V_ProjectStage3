export default function VisitorLogo({ size = "lg", suffix }: { size?: "sm" | "lg"; suffix?: string }) {
  const lg = size === "lg";
  return (
    <div className={`inline-flex items-center ${lg ? "gap-2.5" : "gap-2"}`}>
      <span className={`font-black tracking-tight text-accent ${lg ? "text-[34px]" : "text-[22px]"}`}>ویزیتور</span>
      {suffix ? (
        <span
          className={`rounded-full border border-separator bg-fill font-bold text-accent ${
            lg ? "px-3 py-1 text-[13px]" : "px-2.5 py-0.5 text-[11px]"
          }`}
        >
          {suffix}
        </span>
      ) : null}
    </div>
  );
}
