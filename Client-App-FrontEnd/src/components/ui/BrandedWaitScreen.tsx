import { ContainerTextFlip, VISITOR_TAGLINE_WORDS } from "@/components/ui/container-text-flip";

function ActivitySpinner({ size = 22 }: { size?: number }) {
  return (
    <div
      className="ios-activity relative shrink-0 text-white"
      style={{ width: size, height: size }}
      aria-hidden
    >
      {Array.from({ length: 12 }, (_, index) => (
        <span
          key={index}
          className="absolute left-1/2 top-0 h-[23.6%] w-[9.5%] origin-[center_212%] rounded-full bg-current"
          style={{
            transform: `rotate(${index * 30}deg)`,
            opacity: 0.9 - index * 0.068,
          }}
        />
      ))}
    </div>
  );
}

export default function BrandedWaitScreen({ overlay = false }: { overlay?: boolean }) {
  const stage = (
    <div
      className="relative flex h-full min-h-0 w-full flex-col items-center justify-center overflow-hidden bg-[#172554] text-white branded-wait-in"
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-label="در حال بارگذاری"
    >
      <div className="relative z-10 flex flex-col items-center justify-center gap-3 px-6">
        <div className="uber-display-xxl text-center text-[48px] sm:text-[52px] text-white">
          ویزیتور
        </div>
        <div className="flex items-baseline justify-center gap-2">
          <span className="text-[18px] font-medium text-[#bfdbfe]">سفارش عمده</span>
          <ContainerTextFlip
            className="text-[18px] font-medium text-white"
            words={[...VISITOR_TAGLINE_WORDS]}
          />
        </div>
        <div className="h-3 w-px" />
        <ActivitySpinner />
      </div>
    </div>
  );

  if (!overlay) {
    return <div className="flex min-h-0 flex-1 w-full">{stage}</div>;
  }

  return (
    <div className="fixed inset-0 z-[80] flex justify-center bg-[#172554]">
      <div className="h-full w-full">{stage}</div>
    </div>
  );
}
