import { useState } from "react";
import { useNavigate } from "react-router-dom";
import BackHeader from "@/components/layout/BackHeader";
import PickupPin from "@/components/map/PickupPin";
import PinMap from "@/components/map/PinMap";
import BrandedWaitScreen from "@/components/ui/BrandedWaitScreen";
import Button from "@/components/ui/Button";
import TextField from "@/components/ui/TextField";
import { IconStore } from "@/components/icons";
import { useAppStore } from "@/store/useAppStore";
import type { AddressTag } from "@/types";

export default function AddressDetailsPage() {
  const navigate = useNavigate();
  const draft = useAppStore((s) => s.draftPin);
  const saveAddress = useAppStore((s) => s.saveAddress);
  const setToast = useAppStore((s) => s.setToast);
  const [fullAddr, setFullAddr] = useState(draft?.streetLabel ?? "");
  const [unit, setUnit] = useState("");
  const [plaque, setPlaque] = useState("");
  const [title, setTitle] = useState("");
  const [tag, setTag] = useState<AddressTag | null>("store");
  const [branchName, setBranchName] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!draft) {
      navigate("/addresses/search", { replace: true });
      return;
    }
    if (!fullAddr.trim() || !plaque.trim()) {
      setError("آدرس کامل و پلاک الزامی است");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await saveAddress({
        title:
          title ||
          (tag === "store" ? "فروشگاه اصلی" : tag === "warehouse" ? "انبار" : branchName || "شعبه"),
        fullAddress: fullAddr,
        plaque,
        unit,
        tag,
        branchName,
        city: draft.city,
        lat: draft.lat,
        lng: draft.lng,
        streetLabel: draft.streetLabel,
      });
      setToast("آدرس ثبت شد");
      navigate("/addresses", { replace: true });
    } catch (err) {
      const network = err instanceof Error && /failed to fetch|network/i.test(err.message);
      setError(
        network
          ? "ارتباط با سرور برقرار نشد. دوباره تلاش کنید."
          : "ثبت آدرس انجام نشد. دوباره تلاش کنید.",
      );
    } finally {
      setSaving(false);
    }
  };

  const tags: { key: AddressTag; label: string }[] = [
    { key: "store", label: "فروشگاه اصلی" },
    { key: "warehouse", label: "انبار" },
    { key: "branch", label: "شعبه" },
  ];

  return (
    <div className="relative flex-1 min-h-0 overflow-y-auto bg-page" dir="rtl">
      {saving && <BrandedWaitScreen overlay />}
      <BackHeader title="جزئیات آدرس" />
      <div className="h-48 relative bg-fill">
        {draft && (
          <PinMap lat={draft.lat} lng={draft.lng} zoom={16} interactive={false}>
            <PickupPin compact />
          </PinMap>
        )}
        <button
          type="button"
          onClick={() => navigate("/addresses/map")}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-card text-text-primary text-[13px] font-medium px-5 min-h-10 rounded-[999px] uber-elev-3"
        >
          ویرایش موقعیت مکانی
        </button>
      </div>

      <div className="max-w-xl mx-auto p-4 md:py-8 pb-10 space-y-4">
        <div className="uber-card-content border border-border/70 p-5">
          <label className="text-[14px] font-medium block mb-2">
            آدرس کامل <span className="text-error">*</span>
          </label>
          <textarea
            value={fullAddr}
            onChange={(e) => setFullAddr(e.target.value)}
            className="w-full min-h-[76px] rounded-[8px] border-2 border-transparent focus:border-ink bg-fill p-3.5 text-[15px] outline-none"
          />
          <div className="flex gap-3 mt-3">
            <div className="flex-1">
              <label className="text-[14px] font-medium block mb-1.5">واحد</label>
              <TextField value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="واحد" />
            </div>
            <div className="flex-1">
              <label className="text-[14px] font-medium block mb-1.5">
                پلاک <span className="text-error">*</span>
              </label>
              <TextField value={plaque} onChange={(e) => setPlaque(e.target.value)} placeholder="پلاک" />
            </div>
          </div>
          <label className="text-[14px] font-medium mt-3.5 block mb-1.5">عنوان آدرس</label>
          <TextField
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="عنوان دلخواه شما (اختیاری)"
          />
        </div>

        <div className="uber-card-content border border-border/70 p-5">
          <div className="text-[13px] text-text-secondary mb-3">نوع آدرس</div>
          <div className="flex gap-2">
            {tags.map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setTag(t.key)}
                className={`flex-1 min-h-12 px-2 rounded-[999px] text-[13px] font-medium transition-colors flex items-center justify-center gap-1.5 ${
                  tag === t.key
                    ? "bg-ink text-inverse"
                    : "bg-fill text-text-primary hover:bg-[#e2e2e2]"
                }`}
              >
                <IconStore color="currentColor" />
                <span>{t.label}</span>
              </button>
            ))}
          </div>
          {tag === "branch" && (
            <TextField
              className="mt-3"
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="نام شعبه را وارد کنید"
            />
          )}
        </div>

        {error && <p className="text-error text-sm">{error}</p>}
        <Button variant="large-rounded" type="button" loading={saving} onClick={save}>
          ثبت آدرس
        </Button>
      </div>
    </div>
  );
}
