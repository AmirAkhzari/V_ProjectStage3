import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { handleAdminError, submitBlocked, type AdminNotice } from "@/lib/adminError";
import { httpMedia, loadMediaApi, type EditorState, type MediaApi } from "@/media/api";
import { checkImageFile } from "@/media/fileCheck";
import { MEDIA_LIMITS } from "@/media/limits";
import { approvedHttps, mediaLabel, plainReason } from "@/media/status";
import { toFaNum } from "@/lib/format";
import { useSessionStore } from "@/store/useSessionStore";

function shownLive(state: EditorState, legacy?: string | null) {
  const url = state?.live?.status === "approved" ? approvedHttps("approved", state.live.url) : null;
  return {
    live: url || legacy || null,
    status: state?.pending?.status ?? (url ? "approved" : null),
    reason: state?.pending?.reason,
  };
}

export default function ImageUpload({
  productId,
  legacy,
  api,
}: {
  productId: string;
  legacy?: string | null;
  api?: MediaApi;
}) {
  const [client, setClient] = useState<MediaApi>(api ?? httpMedia);
  const navigate = useNavigate();
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [attested, setAttested] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [reason, setReason] = useState<string | undefined>();
  const [live, setLive] = useState<string | null>(legacy ?? null);
  const [notice, setNotice] = useState<AdminNotice | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const inputId = `media-${productId}`;

  useEffect(() => {
    if (api) {
      setClient(api);
      return;
    }
    void loadMediaApi().then(setClient);
  }, [api]);

  useEffect(() => {
    let on = true;
    void client.getEditorState(productId).then((state) => {
      if (!on) return;
      const next = shownLive(state, legacy);
      setStatus(next.status);
      setReason(next.reason);
      setLive(next.live);
    });
    return () => {
      on = false;
    };
  }, [client, legacy, productId]);

  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (!notice?.retryAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [notice?.retryAt]);

  const shown = preview || live;
  const megabytes = Math.round(MEDIA_LIMITS.maxBytes / (1024 * 1024));

  const upload = async () => {
    if (!file || !attested) return;
    try {
      const checked = await checkImageFile(file);
      const created = await client.createUpload({
        productId,
        mime: checked.mime,
        bytes: file.size,
        attestation: true,
        attestationVersion: MEDIA_LIMITS.attestationVersion,
        idempotencyKey,
      });
      setStatus("uploading");
      await client.putFile(created.putUrl, file, created.headers);
      const done = await client.completeUpload(created.uploadId);
      const next = shownLive(await client.getEditorState(productId), legacy);
      setStatus(next.status ?? done.status);
      setReason(next.reason);
      setLive(next.live);
      setFile(null);
      setPreview(null);
      setAttested(false);
      setIdempotencyKey(crypto.randomUUID());
    } catch (err) {
      setNotice(
        await handleAdminError(err, {
          logout: () => useSessionStore.getState().logout(),
          redirect: (path) => navigate(path),
        }),
      );
    }
  };

  return (
    <div className="grid gap-3">
      <div className="flex aspect-square items-center justify-center overflow-hidden rounded-xl bg-fill">
        {shown ? (
          <img src={shown} alt={preview ? "پیش‌نمایش" : "تصویر کالا"} className="size-full object-cover" />
        ) : (
          <span className="text-[13px] text-label-secondary">بدون تصویر</span>
        )}
      </div>
      <p role="status" aria-live="polite" className="text-[12px] text-label-secondary">
        {preview ? "پیش‌نمایش" : status ? mediaLabel(status) : live ? "تصویر فعلی" : "بدون تصویر"}
        {status === "rejected" && reason ? ` — ${plainReason(reason)}` : ""}
        {notice ? ` — ${notice.message}` : ""}
      </p>
      <label htmlFor={inputId} className="text-[12px] font-medium">
        فایل تصویر
      </label>
      <input
        id={inputId}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="block w-full text-[12px]"
        onChange={(event) => {
          setFile(event.target.files?.[0] ?? null);
          setAttested(false);
          setNotice(null);
          setIdempotencyKey(crypto.randomUUID());
        }}
      />
      <label className="flex items-center gap-2 text-[12px]">
        <Checkbox checked={attested} onCheckedChange={(value) => setAttested(value === true)} />
        {MEDIA_LIMITS.attestationText}
      </label>
      <p className="text-[11px] text-label-tertiary">
        حداکثر {toFaNum(megabytes)} مگابایت، ضلع حداقل {toFaNum(MEDIA_LIMITS.minEdge)}
      </p>
      <Button type="button" disabled={!file || !attested || submitBlocked(notice, now)} onClick={() => void upload()}>
        بارگذاری تصویر
      </Button>
    </div>
  );
}
