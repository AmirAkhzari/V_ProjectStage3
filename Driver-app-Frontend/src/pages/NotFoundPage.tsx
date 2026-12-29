import { Link } from "react-router-dom";
import { MapPinOff } from "lucide-react";
import EmptyState from "@/components/ui/EmptyState";

export default function NotFoundPage() {
  return (
    <div className="mx-auto flex w-full max-w-lg flex-1 items-center justify-center p-4">
      <div className="card-elev w-full rounded-[24px]">
        <EmptyState
          icon={<MapPinOff />}
          title="صفحه پیدا نشد"
          action={
            <Link
              to="/"
              className="flex h-11 items-center justify-center rounded-full bg-cta px-6 font-semibold text-white transition-colors hover:bg-cta-hover"
            >
              بازگشت به توزیع امروز
            </Link>
          }
        />
      </div>
    </div>
  );
}
