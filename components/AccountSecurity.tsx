"use client";

import { startRegistration } from "@simplewebauthn/browser";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { accountSecurityCopy } from "@/lib/account-security-copy";
import { authErrorMessage } from "@/lib/auth-error-copy";
import { pushEndpoint } from "@/lib/browser-push";
import { useLanguage } from "./LanguageProvider";

const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

const send = (method: string, path: string, body?: unknown) =>
  fetch(`${basePath}/api/auth/${path}/`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** The server also ends push in every other browser. This one keeps it. */
const signOutOthers = async (method: string, path: string, body?: object) =>
  send(method, path, { ...body, pushEndpoint: await pushEndpoint() });

async function addPasskey() {
  const started = await send("POST", "passkey/add/options");
  if (!started.ok) return started;
  const { options } = await started.json();
  return send("POST", "passkey/add/verify", await startRegistration({ optionsJSON: options }));
}

export function AccountSecurity({
  email,
  passkeys,
  googleLinked,
}: {
  email: string;
  passkeys: { id: string; createdAt: Date; lastUsedAt: Date | null }[];
  googleLinked: boolean;
}) {
  const { language } = useLanguage();
  const copy = accountSecurityCopy[language];
  const router = useRouter();
  const outcome = useRef<HTMLParagraphElement>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ done: boolean; text: string } | null>(null);
  const [passkeySupported, setPasskeySupported] = useState(false);
  useEffect(() => setPasskeySupported(Boolean(window.PublicKeyCredential)), []);
  useEffect(() => outcome.current?.focus(), [result]);
  const date = (value: Date) =>
    new Intl.DateTimeFormat(language, { dateStyle: "medium", timeZone: "UTC" }).format(value);

  async function run(change: () => Promise<Response>, doneText: string) {
    setBusy(true);
    setResult(null);
    try {
      const response = await change();
      if (response.ok) router.refresh();
      setResult({
        done: response.ok,
        text: response.ok
          ? doneText
          : authErrorMessage(language, (await response.json()).error, copy.failed),
      });
      return response.ok;
    } catch (reason) {
      const name = reason instanceof Error ? reason.name : "";
      const text =
        name === "InvalidStateError"
          ? copy.passkeyExists
          : name === "NotAllowedError"
            ? copy.passkeyCancelled
            : copy.failed;
      setResult({ done: false, text });
    } finally {
      setBusy(false);
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const password = new FormData(form).get("password");
    const save = () => signOutOthers("PUT", "password", { password });
    if (await run(save, copy.passwordSaved)) form.reset();
  }

  return (
    <section aria-labelledby="security">
      <h2 id="security">{copy.heading}</h2>
      <p>{copy.recently}</p>
      {result && (
        <p role={result.done ? "status" : "alert"} tabIndex={-1} ref={outcome}>
          {result.text}
        </p>
      )}
      <form onSubmit={changePassword}>
        {/* Password managers use the address to update the right entry. */}
        <input hidden readOnly autoComplete="username" value={email} />
        <p>
          <label>
            {copy.newPassword}{" "}
            <input
              required
              minLength={12}
              name="password"
              type="password"
              autoComplete="new-password"
            />
          </label>
        </p>
        <button type="submit" disabled={busy}>
          {copy.savePassword}
        </button>
      </form>
      {passkeys.length > 0 && (
        <ul>
          {passkeys.map(({ id, createdAt, lastUsedAt }, index) => (
            <li key={id}>
              <p>
                {copy.passkey} {index + 1}, {copy.added} {date(createdAt)}
                {lastUsedAt && `, ${copy.lastUsed} ${date(lastUsedAt)}`}{" "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => run(() => send("DELETE", "passkey", { id }), copy.passkeyRemoved)}
                >
                  {copy.removePasskey(index + 1)}
                </button>
              </p>
            </li>
          ))}
        </ul>
      )}
      {passkeySupported && (
        <p>
          <button type="button" disabled={busy} onClick={() => run(addPasskey, copy.passkeyAdded)}>
            {copy.addPasskey}
          </button>
        </p>
      )}
      {googleLinked && (
        <p>
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => send("DELETE", "google"), copy.googleRemoved)}
          >
            {copy.removeGoogle}
          </button>
        </p>
      )}
      <p>
        <button
          type="button"
          disabled={busy}
          onClick={() => run(() => signOutOthers("DELETE", "sessions"), copy.othersSignedOut)}
        >
          {copy.signOutOthers}
        </button>
      </p>
    </section>
  );
}
