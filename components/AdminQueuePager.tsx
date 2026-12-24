import Link from "next/link";
import { useRef } from "react";
import { adminQueuePageSize, type AdminQueuePage } from "@/lib/admin-queue";
import { useLanguage } from "./LanguageProvider";

export function AdminQueuePager({
  label,
  page: { start, total },
  rows,
  decided,
  href,
}: {
  label: string;
  page: AdminQueuePage;
  rows: number;
  /** Rows of this page that left the pending queue since it was loaded. */
  decided: number;
  href: (start: number) => string;
}) {
  const { ta } = useLanguage();
  const queue = useRef<HTMLDivElement>(null);
  // The new page may not show the clicked link or any link, so the focus moves to an element that stays.
  const keepFocus = () => queue.current?.focus();
  const end = start + rows;
  return (
    <div ref={queue} tabIndex={-1} role="group" aria-label={label}>
      {(start > 0 || end < total) && (
        <nav className="correctionQueueNav" aria-label={label}>
          {start > 0 && (
            <Link
              className="correctionQueueLink"
              href={href(Math.max(0, start - adminQueuePageSize))}
              scroll={false}
              onClick={keepFocus}
            >
              {ta("previousPage")}
            </Link>
          )}
          <span aria-live="polite">
            {start + 1}–{end} / {total}
          </span>
          {end < total && (
            <Link
              className="correctionQueueLink"
              href={href(end - decided)}
              scroll={false}
              onClick={keepFocus}
            >
              {ta("nextPage")}
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
