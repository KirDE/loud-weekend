"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { emailConfirmationCopy } from "@/lib/email-confirmation-copy";
import { useLanguage } from "./LanguageProvider";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export function EmailConfirmation() {
  const t = emailConfirmationCopy[useLanguage().language];
  const token = useRef("");
  const outcome = useRef<HTMLParagraphElement>(null);
  const [state, setState] = useState<"busy" | "ready" | "confirmed" | "invalid" | "failed">("busy");
  useEffect(() => {
    // Browsers do not send the fragment, so the token stays out of access logs.
    token.current = new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "";
    setState(token.current ? "ready" : "invalid");
  }, []);
  useEffect(() => {
    // The clicked button is disabled or gone by now, so keep the keyboard position on the answer.
    if (token.current) outcome.current?.focus();
  }, [state]);

  async function confirm() {
    setState("busy");
    try {
      const response = await fetch(`${basePath}/api/auth/email-verification/confirm/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token.current }),
      });
      const rejected = response.status === 400 || response.status === 410;
      setState(response.ok ? "confirmed" : rejected ? "invalid" : "failed");
    } catch {
      setState("failed");
    }
  }

  const finished = state === "confirmed" || state === "invalid";
  return (
    <section className="notificationPage" aria-busy={state === "busy"}>
      <h1>{t.title}</h1>
      {!finished && <p>{t.intro}</p>}
      {(finished || state === "failed") && (
        <p
          className="notificationMessage"
          role={state === "confirmed" ? "status" : "alert"}
          tabIndex={-1}
          ref={outcome}
        >
          {t[state]}
        </p>
      )}
      {finished ? (
        <Link className="outlineButton" href="/notifications/">
          {t.settings}
        </Link>
      ) : (
        <button type="button" disabled={state === "busy"} onClick={() => void confirm()}>
          {t.confirm}
        </button>
      )}
    </section>
  );
}
