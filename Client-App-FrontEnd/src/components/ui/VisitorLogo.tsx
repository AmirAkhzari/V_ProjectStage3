export default function VisitorLogo({
  size = "lg",
  tone,
}: {
  size?: "sm" | "lg";
  tone?: "dark" | "light";
}) {
  const textTone =
    tone === "dark" ? "text-white" : tone === "light" ? "text-[#1e40af]" : "text-[#1e40af] dark:text-white";

  return (
    <div className="inline-flex items-center">
      <span
        className={`${textTone} font-bold tracking-normal ${
          size === "lg" ? "text-[34px] leading-[40px]" : "text-[22px] leading-[28px]"
        }`}
      >
        ویزیتور
      </span>
    </div>
  );
}
