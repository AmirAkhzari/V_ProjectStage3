import type { ReactNode } from "react";

export default function EmptyState({
  icon,
  title,
  body,
}: {
  icon: ReactNode;
  title: string;
  body?: string;
}) {
  return (
    <div className="uber-card-soft flex flex-col items-center justify-center text-center px-8 py-12 my-4">
      <div className="mb-5">{icon}</div>
      <div className="uber-display-md text-[22px] text-text-primary mb-2">{title}</div>
      {body ? <p className="text-[15px] text-text-secondary leading-6 max-w-[300px]">{body}</p> : null}
    </div>
  );
}
