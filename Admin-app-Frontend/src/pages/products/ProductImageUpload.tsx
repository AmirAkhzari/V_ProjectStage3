import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { ImagePlus, Link2, Loader2, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { toFaNum } from "@/lib/format";

const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_BYTES = 5 * 1024 * 1024;

export interface ProductImageUploadProps {
  value: string;
  onChange: (url: string) => void;
  onUpload: (file: File) => Promise<{ url: string }>;
  disabled?: boolean;
  uploading?: boolean;
  error?: string;
}

function validateImageFile(file: File): string | null {
  if (!ALLOWED_TYPES.has(file.type)) {
    return "فرمت مجاز فقط JPG، PNG یا WebP است";
  }
  if (file.size > MAX_BYTES) {
    return "حجم تصویر نباید بیشتر از ۵ مگابایت باشد";
  }
  return null;
}

export default function ProductImageUpload({
  value,
  onChange,
  onUpload,
  disabled = false,
  uploading = false,
  error,
}: ProductImageUploadProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [fileMeta, setFileMeta] = useState<{ name: string; sizeKb: number } | null>(null);

  const handleFile = async (file: File | undefined) => {
    if (!file || disabled || uploading) return;
    const validationError = validateImageFile(file);
    if (validationError) {
      setLocalError(validationError);
      return;
    }
    setLocalError(null);
    try {
      const res = await onUpload(file);
      onChange(res.url);
      setFileMeta({ name: file.name, sizeKb: Math.max(1, Math.round(file.size / 1024)) });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "آپلود تصویر ناموفق بود");
    }
  };

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    void handleFile(file);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (disabled || uploading) return;
    const file = e.dataTransfer.files?.[0];
    void handleFile(file);
  };

  const activeError = localError ?? error;

  return (
    <div className="grid gap-3">
      <input
        ref={inputRef}
        type="file"
        accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
        className="hidden"
        disabled={disabled || uploading}
        onChange={onFileChange}
        aria-label="انتخاب فایل تصویر محصول"
      />

      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled && !uploading) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "relative flex aspect-square flex-col items-center justify-center overflow-hidden rounded-xl border border-dashed transition-colors",
          dragging ? "border-brand bg-brand/5" : "border-separator bg-fill",
          disabled && "opacity-75",
        )}
      >
        {value ? (
          <img
            src={value}
            alt="پیش‌نمایش تصویر محصول"
            className="size-full object-cover"
            onError={(e) => ((e.target as HTMLImageElement).style.visibility = "hidden")}
          />
        ) : (
          <div className="flex flex-col items-center gap-2 px-4 text-center text-label-secondary">
            <ImagePlus className="size-8 opacity-60" />
            <span className="text-[12px]">تصویر محصول را بکشید و رها کنید یا انتخاب کنید</span>
            <span className="text-[11px] opacity-75">JPG، PNG یا WebP · حداکثر ۵ مگابایت</span>
          </div>
        )}

        {uploading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/80 backdrop-blur-xs">
            <Loader2 className="size-6 animate-spin text-brand" />
            <span className="text-[12px] font-medium">در حال آپلود تصویر…</span>
          </div>
        )}
      </div>

      {fileMeta && (
        <div className="flex items-center justify-between rounded-lg bg-fill px-2.5 py-1.5 text-[11px] text-label-secondary">
          <span className="truncate">{fileMeta.name}</span>
          <span className="shrink-0">{toFaNum(fileMeta.sizeKb)} KB</span>
        </div>
      )}

      {!disabled && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="flex-1"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            <Upload className="size-3.5" />
            {value ? "تغییر تصویر" : "انتخاب و آپلود تصویر"}
          </Button>
          {value && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={uploading}
              onClick={() => {
                onChange("");
                setFileMeta(null);
                setLocalError(null);
              }}
              aria-label="حذف تصویر"
            >
              <Trash2 className="size-3.5 text-destructive" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowUrlInput((s) => !s)}
            aria-label="وارد کردن لینک مستقیم"
            title="وارد کردن لینک مستقیم"
          >
            <Link2 className="size-3.5" />
          </Button>
        </div>
      )}

      {(showUrlInput || disabled) && (
        <div className="grid gap-1">
          <label htmlFor="img" className="text-[12px] text-label-secondary">
            آدرس مستقیم تصویر
          </label>
          <Input
            id="img"
            dir="ltr"
            readOnly={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="https://... یا /images/..."
          />
        </div>
      )}

      {activeError && (
        <p role="alert" className="text-[12px] text-destructive">
          {activeError}
        </p>
      )}
    </div>
  );
}
