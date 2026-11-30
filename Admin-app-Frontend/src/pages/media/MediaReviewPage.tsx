import { useEffect, useState } from "react";
import PageHeader from "@/components/shared/PageHeader";
import EmptyState from "@/components/shared/EmptyState";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { httpMedia, loadMediaApi, type MediaApi, type ReviewItem } from "@/media/api";
import { mediaLabel, plainReason } from "@/media/status";
import { ApiClientError } from "@/lib/adminError";
import { useCan } from "@/store/useSessionStore";

export default function MediaReviewPage({ api }: { api?: MediaApi }) {
  const [client, setClient] = useState<MediaApi>(api ?? httpMedia);
  const canReview = useCan("products.manage");
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [missing, setMissing] = useState(false);
  const [reason, setReason] = useState("");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (api) setClient(api);
    else void loadMediaApi().then(setClient);
  }, [api]);

  useEffect(() => {
    let on = true;
    void client
      .getReviewQueue()
      .then((rows) => on && setItems(rows))
      .catch((err: unknown) => {
        if (on && err instanceof ApiClientError && err.status === 404) setMissing(true);
      });
    return () => {
      on = false;
    };
  }, [client, tick]);

  if (!canReview || missing) return <EmptyState title="موردی پیدا نشد" className="py-32" />;

  return (
    <>
      <PageHeader title="بررسی تصویرها" description="تصویرهای در انتظار تأیید" />
      {items.length === 0 ? <EmptyState title="موردی برای بررسی نیست" /> : null}
      <div className="grid gap-3">
        {items.map((item) => (
          <article key={item.uploadId} className="grid gap-2 rounded-xl bg-card p-4">
            <div className="text-[13px]">
              وضعیت: {mediaLabel(item.status)} — شرکت پخش: <span dir="ltr">{item.tenantId ?? "سراسری"}</span>
            </div>
            <Textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="دلیل رد، در صورت نیاز"
            />
            <div className="flex gap-2">
              <Button
                type="button"
                onClick={() => void client.approve(item.uploadId).then(() => setTick((value) => value + 1))}
              >
                تأیید
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() =>
                  void client.reject(item.uploadId, plainReason(reason)).then(() => setTick((value) => value + 1))
                }
              >
                رد تصویر
              </Button>
            </div>
            {item.reason ? <p>{plainReason(item.reason)}</p> : null}
          </article>
        ))}
      </div>
    </>
  );
}
