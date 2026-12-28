export default function ProBadge({ detail = false }: { detail?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 shrink-0">
      <span className="text-[11px] font-medium bg-[#1e40af] text-white px-2.5 py-0.5 rounded-[999px]">
        Pro
      </span>
      {detail ? (
        <span className="text-[12px] text-text-secondary">ارسال سریع‌تر و اولویت ظرفیت</span>
      ) : null}
    </span>
  );
}
