import { useNavigate } from "react-router-dom";
import { IconMapPin, IconPlus, IconSearch } from "@/components/icons";
import { useAppStore } from "@/store/useAppStore";

export default function AddressSelectPage() {
  const navigate = useNavigate();
  const addresses = useAppStore((s) => s.addresses);
  const selectedId = useAppStore((s) => s.selectedAddressId);
  const selectAddress = useAppStore((s) => s.selectAddress);

  return (
    <div className="flex-1 min-h-0 relative overflow-hidden bg-page flex items-end md:items-center justify-center p-0 md:p-6">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-sm" />
      <div
        className="relative z-10 w-full max-w-lg bg-card rounded-t-[16px] md:rounded-[16px] p-6 pb-8 sheet-up uber-elev-2"
        dir="rtl"
      >
        <div className="md:hidden w-10 h-1 rounded-full bg-border mx-auto mb-5" />
        <div className="flex justify-between items-center mb-4">
          <span className="uber-display-md text-[22px]">انتخاب آدرس مغازه</span>
          <button
            type="button"
            onClick={() => navigate("/addresses/search")}
            className="flex items-center gap-1.5 px-4 py-2 rounded-[999px] bg-ink text-inverse font-medium text-[13px]"
          >
            <IconPlus size={15} /> افزودن آدرس
          </button>
        </div>

        <button
          type="button"
          onClick={() => navigate("/addresses/search")}
          className="w-full bg-fill hover:bg-[#e2e2e2] rounded-[8px] px-4 py-3.5 flex items-center gap-2.5 mb-4 text-text-secondary min-h-12 transition-colors"
        >
          <IconSearch size={16} /> جستجوی آدرس، محله یا خیابان
        </button>

        <div className="max-h-72 overflow-y-auto divide-y divide-border/70">
          {addresses.length === 0 && (
            <p className="text-sm text-text-secondary py-8 text-center">هنوز آدرسی ثبت نشده</p>
          )}
          {addresses.map((addr) => (
            <button
              key={addr.id}
              type="button"
              onClick={async () => {
                await selectAddress(addr.id);
                navigate("/");
              }}
              className="w-full flex items-center gap-3.5 py-3.5 text-right hover:bg-fill/50 px-2 rounded-[8px]"
            >
              <span
                className={`w-[22px] h-[22px] rounded-full border-2 flex items-center justify-center shrink-0 ${
                  selectedId === addr.id ? "border-ink" : "border-border"
                }`}
              >
                {selectedId === addr.id && <span className="w-2.5 h-2.5 rounded-full bg-ink" />}
              </span>
              <div className="flex-1 min-w-0">
                <div className="font-medium flex items-center gap-1.5">
                  <IconMapPin size={14} /> {addr.title || "آدرس"}
                </div>
                <div className="text-[13px] text-text-secondary mt-1 truncate">{addr.fullAddress}</div>
              </div>
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => navigate("/")}
          className="w-full mt-5 min-h-11 rounded-[999px] bg-fill text-text-primary text-[14px] font-medium hover:bg-[#e2e2e2]"
        >
          انصراف
        </button>
      </div>
    </div>
  );
}
