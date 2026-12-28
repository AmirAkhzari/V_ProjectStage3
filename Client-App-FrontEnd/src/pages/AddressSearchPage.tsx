import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import BackHeader from "@/components/layout/BackHeader";
import { IconMapPin, IconSearch, IconX } from "@/components/icons";
import { CITIES } from "@/data/cities";
import { scoreText } from "@/lib/search";
import { normalizePersian } from "@/lib/format";
import { useAppStore } from "@/store/useAppStore";

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const idx = normalizePersian(text).indexOf(normalizePersian(query));
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <span className="underline underline-offset-4 font-bold">{text.slice(idx, idx + query.length)}</span>
      {text.slice(idx + query.length)}
    </>
  );
}

export default function AddressSearchPage() {
  const navigate = useNavigate();
  const setDraftPin = useAppStore((s) => s.setDraftPin);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const results = useMemo(() => {
    if (!query.trim()) return [];
    return CITIES.map((c) => ({
      ...c,
      s: Math.max(scoreText(c.main, query), scoreText(c.sub, query) * 0.6),
    }))
      .filter((c) => c.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 8);
  }, [query]);

  return (
    <div className="flex-1 flex flex-col bg-page min-h-0" dir="rtl">
      <BackHeader title="جستجوی آدرس" />
      <div className="max-w-2xl w-full mx-auto px-5 pt-6">
        <h1 className="uber-display-lg text-[28px] mb-4">جستجوی آدرس</h1>
        <div className="flex items-center gap-2.5 min-h-[52px] px-4 rounded-[8px] border-2 border-transparent focus-within:border-ink bg-fill">
          <IconSearch />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="نام شهر، محله یا خیابان..."
            className="flex-1 bg-transparent outline-none text-[16px]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="size-8 rounded-[999px] hover:bg-[#e2e2e2] flex items-center justify-center"
            >
              <IconX size={16} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto mt-3">
        <div className="max-w-2xl w-full mx-auto px-5">
          {!query && (
            <p className="py-10 text-center text-text-secondary text-[14px] leading-7">
              برای مثال «ته» را تایپ کنید تا تهران پیشنهاد داده شود
            </p>
          )}
          {query && results.length === 0 && (
            <p className="py-10 text-center text-text-secondary">نتیجه‌ای یافت نشد</p>
          )}
          <div className="divide-y divide-border/70 bg-card rounded-[16px] border border-border/70 overflow-hidden">
            {results.map((r) => (
              <button
                key={r.main}
                type="button"
                onClick={() => {
                  setDraftPin({ city: r.main, lat: r.lat, lng: r.lng, streetLabel: r.main });
                  navigate("/addresses/map");
                }}
                className="w-full flex items-center gap-3.5 px-4 py-3.5 text-right hover:bg-fill/60 transition-colors"
              >
                <div className="size-10 rounded-[999px] bg-fill text-text-primary flex items-center justify-center shrink-0">
                  <IconMapPin size={18} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-[15px]">
                    <Highlight text={r.main} query={query} />
                  </div>
                  <div className="text-[13px] text-text-secondary mt-0.5">
                    <Highlight text={r.sub} query={query} />
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
