import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useIdempotencyKey } from "@/catalogOffer/idempotency";
import { handleAdminError, submitBlocked, type AdminNotice } from "@/lib/adminError";
import { httpMedia, loadMediaApi, type MediaApi } from "@/media/api";
import { checkImageFile } from "@/media/fileCheck";
import { MEDIA_LIMITS } from "@/media/limits";
import { approvedHttps, mediaLabel, plainReason } from "@/media/status";
import { toFaNum } from "@/lib/format";
import { useSessionStore } from "@/store/useSessionStore";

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
  const idempotencyKey = useIdempotencyKey();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [attested, setAttested] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [reason, setReason] = useState<string | undefined>();
  const [live, setLive] = useState<string | null>(legacy ?? null);
  const [notice, setNotice] = useState<AdminNotice | null>(null);
  const [now, setNow] = useState(() => Date.now());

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
      if (!on || !state) return;
      setStatus(state.status);
      setReason(state.reason);
      setLive(approvedHttps(state.status === "approved" ? "approved" : statusOf(state), state.url) || legacy || null);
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
      setStatus(done.status);
      setPreview(null);
      const next = await client.getEditorState(productId);
      setReason(next?.reason);
      setLive(approvedHttps("approved", next?.url) || legacy || null);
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
          <img src={shown} alt="" className="size-full object-cover" />
        ) : (
          <span className="text-[13px] text-label-secondary">بدون تصویر</span>
        )}
      </div>
      <p role="status" aria-live="polite" className="text-[12px] text-label-secondary">
        {status ? mediaLabel(status) : live ? "تصویر فعلی" : "بدون تصویر"}
        {status === "rejected" && reason ? ` — ${plainReason(reason)}` : ""}
      </p>
      <input
        id={`media-${productId}`}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="block w-full text-[12px]"
        onChange={(event) => {
          setFile(event.target.files?.[0] ?? null);
          setAttested(false);
          setNotice(null);
        }}
      />
      <label className="flex items-center gap-2 text-[12px]">
        <Checkbox checked={attested} onCheckedChange={(value) => setAttested(value === true)} />
        {MEDIA_LIMITS.attestationText}
      </label>
      <p className="text-[11px] text-label-tertiary">
        حداکثر {toFaNum(5)} مگابایت، ضلع حداقل {toFaNum(MEDIA_LIMITS.minEdge)}
      </p>
      {notice ? (
        <p role="alert" className="text-[12px] text-destructive">
          {notice.message}
        </p>
      ) : null}
      <Button type="button" disabled={!file || !attested || submitBlocked(notice, now)} onClick={() => void upload()}>
        بارگذاری تصویر
      </Button>
    </div>
  );
}

function statusOf(state: { status: string; url?: string }) {
  return state.url ? "approved" : undefined;
}
