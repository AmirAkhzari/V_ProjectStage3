import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import PickupPin from "@/components/map/PickupPin";
import PinMap, { type PinMapHandle } from "@/components/map/PinMap";
import { IconChevronRight, IconCrosshair, IconMapPin, IconSearch } from "@/components/icons";
import { nearestCity, pinLabel } from "@/lib/geo";
import { useAppStore } from "@/store/useAppStore";

export default function MapPage() {
  const navigate = useNavigate();
  const draft = useAppStore((s) => s.draftPin);
  const setDraftPin = useAppStore((s) => s.setDraftPin);
  const mapRef = useRef<PinMapHandle>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const [label, setLabel] = useState(draft ? pinLabel(draft.lat, draft.lng) : "موقعیت انتخابی");
  const [lifting, setLifting] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [sheetH, setSheetH] = useState(220);
  const liftingRef = useRef(false);

  useEffect(() => {
    if (!draft) navigate("/addresses/search", { replace: true });
  }, [draft, navigate]);

  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet) return;
    const sync = () => setSheetH(Math.ceil(sheet.getBoundingClientRect().height));
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(sheet);
    return () => ro.disconnect();
  }, [draft]);

  if (!draft) return null;

  const confirm = () => {
    const center = mapRef.current?.getCenter();
    if (!center) return;
    const city = nearestCity(center.lat, center.lng);
    setDraftPin({
      city: city.main,
      lat: center.lat,
      lng: center.lng,
      streetLabel: pinLabel(center.lat, center.lng),
    });
    navigate("/addresses/new");
  };

  const locate = () => {
    navigator.geolocation?.getCurrentPosition((pos) => {
      mapRef.current?.setView(pos.coords.latitude, pos.coords.longitude, 16);
    });
  };

  return (
    <div className="flex-1 min-h-0 relative overflow-hidden bg-page">
      <PinMap
        ref={mapRef}
        lat={draft.lat}
        lng={draft.lng}
        zoom={16}
        bottomPadding={sheetH}
        onDragStart={() => {
          liftingRef.current = true;
          setDropping(false);
          setLifting(true);
        }}
        onMoveEnd={(lat, lng) => {
          setLabel(pinLabel(lat, lng));
          if (!liftingRef.current) return;
          liftingRef.current = false;
          setLifting(false);
          setDropping(true);
          window.setTimeout(() => setDropping(false), 280);
        }}
      >
        <PickupPin lifting={lifting} dropping={dropping} label={label} />
      </PinMap>

      <button
        type="button"
        onClick={() => navigate(-1)}
        className="absolute right-4 top-[max(12px,env(safe-area-inset-top))] z-20 size-11 rounded-[999px] uber-glass border text-text-primary uber-elev-3 flex items-center justify-center"
        aria-label="بازگشت"
      >
        <IconChevronRight />
      </button>

      <button
        type="button"
        onClick={locate}
        style={{ bottom: `${sheetH + 24}px` }}
        className="absolute left-4 z-20 size-12 rounded-[999px] uber-glass border text-text-primary uber-elev-3 flex items-center justify-center"
        aria-label="موقعیت من"
      >
        <IconCrosshair />
      </button>

      <div
        ref={sheetRef}
        className="absolute bottom-0 inset-x-0 z-20 max-w-xl mx-auto uber-glass border md:mb-4 md:rounded-[16px] rounded-t-[16px] uber-elev-2 px-5 pt-3 pb-[max(18px,env(safe-area-inset-bottom))]"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-border" />
        <div className="text-[12px] text-text-secondary">مبدأ</div>
        <div className="mt-2">
          <button
            type="button"
            onClick={() => navigate("/addresses/search")}
            className="w-full min-h-12 rounded-[8px] bg-fill px-4 flex items-center gap-3"
          >
            <IconSearch />
            <span className="flex-1 text-right font-medium text-[15px] truncate">{label}</span>
            <IconMapPin size={18} />
          </button>
        </div>
        <p className="mt-2 text-[13px] text-text-secondary">نقشه را حرکت دهید تا موقعیت دقیق شود</p>
        <button
          type="button"
          onClick={confirm}
          className="w-full min-h-[52px] mt-4 rounded-[16px] bg-ink text-inverse font-medium text-[18px]"
        >
          تایید موقعیت
        </button>
      </div>
    </div>
  );
}
