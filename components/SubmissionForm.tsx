"use client";
import { FormEvent, useState } from "react";
import { useLanguage } from "./LanguageProvider";
export function SubmissionForm({ repliesByEmail }: { repliesByEmail: boolean }) {
  const { t, language } = useLanguage();
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(t("submitting"));
    const form = event.currentTarget;
    try {
      const response = await fetch("/api/submissions", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ...Object.fromEntries(new FormData(form)), language }),
      });
      const contentType = response.headers.get("content-type") ?? "";
      const result = contentType.includes("application/json") ? await response.json() : null;
      if (!response.ok || !result?.accepted) {
        setMessage(`${t("failed")} (HTTP ${response.status}).`);
        return;
      }
      setMessage(`${t("received")} (${result.reference}).`);
      form.reset();
    } catch {
      setMessage(t("failed"));
    }
  }
  return (
    <form className="submissionForm" onSubmit={submit}>
      <label>
        {t("festivalName")}
        <input name="name" required minLength={2} maxLength={100} />
      </label>
      <label>
        {t("officialSource")}
        <input name="officialUrl" type="url" required />
      </label>
      <label>
        {t("editionYear")}
        <input name="year" type="number" min="2027" max="2100" required />
      </label>
      <label>
        {t("notes")}
        <textarea name="notes" maxLength={1000} />
      </label>
      {repliesByEmail && (
        <>
          <label>
            {t("replyEmail")}
            <input
              name="replyEmail"
              type="email"
              maxLength={254}
              autoComplete="email"
              aria-describedby="reply-email-use"
            />
          </label>
          <p id="reply-email-use">{t("replyEmailUse")}</p>
        </>
      )}
      <input
        className="honeypot"
        name="website"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
      />
      <button type="submit" className="primaryButton">
        {t("sendReview")}
      </button>
      <p role="status" aria-live="polite">
        {message}
      </p>
    </form>
  );
}
