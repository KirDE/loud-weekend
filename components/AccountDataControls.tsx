"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Language } from "@/lib/language-preference";
import { accountDataCopy } from "@/lib/privacy-copy";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export function AccountDataControls({
  lang,
  signedIn,
  deletionEnabled,
  canSelfDelete,
  children,
}: {
  lang: Language;
  signedIn: boolean;
  deletionEnabled: boolean;
  canSelfDelete: boolean;
  children?: ReactNode;
}) {
  const copy = accountDataCopy[lang];
  const router = useRouter();
  const outcome = useRef<HTMLParagraphElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  useEffect(() => {
    const refresh = () => router.refresh();
    window.addEventListener("loud-weekend-authenticated", refresh);
    return () => window.removeEventListener("loud-weekend-authenticated", refresh);
  }, [router]);
  useEffect(() => {
    if (result === "DELETED") outcome.current?.focus();
  }, [result]);

  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !confirmed) return;
    setBusy(true);
    setResult("");
    try {
      const response = await fetch(`${basePath}/api/auth/delete/`, {
        method: "DELETE",
        headers: { "x-confirm-account-deletion": "true" },
      });
      if (response.status === 204) {
        setResult("DELETED");
        window.dispatchEvent(new Event("loud-weekend-signed-out"));
        router.refresh();
      } else {
        const { code } = await response.json();
        setResult(code);
        setConfirmed(false);
      }
    } catch {
      setResult("UNKNOWN");
      setConfirmed(false);
    } finally {
      setBusy(false);
    }
  }

  if (result === "DELETED")
    return (
      <p role="status" tabIndex={-1} ref={outcome}>
        {copy.removed}
      </p>
    );

  if (!signedIn)
    return (
      <>
        <p>{copy.signIn}</p>
        <button
          type="button"
          onClick={() => window.dispatchEvent(new Event("loud-weekend-open-sign-in"))}
        >
          {copy.openSignIn}
        </button>
      </>
    );

  const deletionAvailable = deletionEnabled && canSelfDelete;
  const error =
    result === "REAUTHENTICATE" || result === "SIGN_IN" || result === "SESSION_CHANGED"
      ? copy.recently
      : result === "OPERATOR_REVIEW"
        ? copy.unavailable
        : result === "UNAVAILABLE"
          ? copy.disabled
          : copy.failure;

  return (
    <>
      <p>{copy.downloadInfo}</p>
      <form method="post" action={`${basePath}/api/auth/export/`}>
        <button type="submit">{copy.download}</button>
      </form>
      {children}
      <h2>{copy.remove}</h2>
      {deletionAvailable ? (
        <form onSubmit={remove}>
          <p>{copy.warning}</p>
          <div>
            <label>
              <input
                type="checkbox"
                required
                checked={confirmed}
                disabled={busy}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              {copy.confirm}
            </label>
          </div>
          <button type="submit" disabled={!confirmed || busy}>
            {copy.remove}
          </button>
        </form>
      ) : (
        <p>{deletionEnabled ? copy.unavailable : copy.disabled}</p>
      )}
      {result && <p role="alert">{error}</p>}
    </>
  );
}
