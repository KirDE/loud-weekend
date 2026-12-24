"use client";

import { ErrorPage } from "@/components/ErrorPage";

export default function PageError({ error, retry }: { error: unknown; retry: () => void }) {
  return <ErrorPage failure={{ error, onRetry: retry }} />;
}
