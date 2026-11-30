import { useEffect, useState } from "react";
import PageHeader from "@/components/shared/PageHeader";
import EmptyState from "@/components/shared/EmptyState";
import ConfirmDialog from "@/components/shared/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { httpMedia, loadMediaApi, type MediaApi, type ReviewItem } from "@/media/api";
import { mediaLabel, plainReason } from "@/media/status";
import { ApiClientError, handleAdminError, unavailableError } from "@/lib/adminError";
import { useCan, useSessionStore } from "@/store/useSessionStore";

export default function MediaReviewPage({ api }: { api?: MediaApi }) {
  const [client, setClient] = useState<MediaApi>(api ?? httpMedia);
  const canReview = useCan("products.manage");
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [missing, setMissing] = useState(false);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (api) setClient(api);
    else void loadMediaApi().then(setClient);
  }, [api]);

  const report = async (err: unknown) => {
    const notice = await handleAdminError(err, {
      logout: () => useSessionStore.getState().logout(),
      redirect: (path) => window.location.assign(path),
    });
    setFailure(err instanceof ApiClientError && err.status === 503 ? unavailableError().message : notice.message);
  };

  useEffect(() => {
    let on = true;
    void client
      .getReviewQueue()
      .then((rows) => {
        if (!on) return;
        setFailure(null);
        setItems(rows);
      })
      .catch((err: unknown) => {
        if (!on) return;
        if (err instanceof ApiClientError && err.status === 404) setMissing(true);
        else void report(err);
      });
    return () => {
      on = false;
    };
  }, [client, tick]);

  if (!canReview || missing) return <EmptyState title="موردی پیدا نشد" className="py-32" />;

  return (
    <>
      <PageHeader title="بررسی تصویرها" description="تصویرهای در انتظار تأیید" />
      {failure ? (
        <p role="alert" className="text-[13px] text-destructive">
          {failure}
        </p>
      ) : null}
      {items.length === 0 && !failure ? <EmptyState title="موردی برای بررسی نیست" /> : null}
      <div className="grid gap-3">
        {items.map((item) => (
          <article key={item.uploadId} className="grid gap-2 rounded-xl bg-card p-4">
            <div className="text-[13px]">
              وضعیت: {mediaLabel(item.status)} — شرکت پخش: <span dir="ltr">{item.tenantId ?? "سراسری"}</span>
            </div>
            <Label htmlFor={`reason-${item.uploadId}`}>دلیل رد</Label>
            <Textarea
              id={`reason-${item.uploadId}`}
              maxLength={160}
              value={reasons[item.uploadId] ?? ""}
              onChange={(event) => setReasons((prev) => ({ ...prev, [item.uploadId]: event.target.value }))}
              placeholder="دلیل رد، در صورت نیاز"
            />
            <div className="flex gap-2">
              <Button
                type="button"
                onClick={() =>
                  void client
                    .approve(item.uploadId)
                    .then(() => setTick((value) => value + 1))
                    .catch((err: unknown) => void report(err))
                }
              >
                تأیید
              </Button>
              <Button type="button" variant="destructive" onClick={() => setRejecting(item.uploadId)}>
                رد تصویر
              </Button>
            </div>
            {item.reason ? <p>{plainReason(item.reason)}</p> : null}
          </article>
        ))}
      </div>
      <ConfirmDialog
        open={Boolean(rejecting)}
        onOpenChange={(open) => !open && setRejecting(null)}
        title="رد تصویر"
        description="این تصویر رد می‌شود."
        confirmLabel="رد کردن"
        destructive
        onConfirm={async () => {
          if (!rejecting) return;
          const id = rejecting;
          try {
            await client.reject(id, plainReason(reasons[id] ?? ""));
            setReasons((prev) => ({ ...prev, [id]: "" }));
            setRejecting(null);
            setTick((value) => value + 1);
          } catch (err) {
            await report(err);
          }
        }}
      />
    </>
  );
}
