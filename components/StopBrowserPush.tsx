"use client";

import { useEffect, useRef, useState } from "react";
import { endBrowserPush, findPushEndpoint } from "@/lib/browser-push";
import { useLanguage } from "./LanguageProvider";

const copy = {
  en: {
    active: "Alerts from an earlier sign-in may still arrive in this browser.",
    stop: "Stop alerts in this browser",
    stopped: "Alerts are stopped in this browser.",
    failed:
      "The browser did not confirm that the alerts are stopped. Try again, " +
      "or block notifications from this site in the browser's site settings.",
  },
  de: {
    active:
      "In diesem Browser können noch Benachrichtigungen aus einer früheren Anmeldung ankommen.",
    stop: "Benachrichtigungen in diesem Browser beenden",
    stopped: "Die Benachrichtigungen in diesem Browser sind beendet.",
    failed:
      "Der Browser hat das Ende der Benachrichtigungen nicht bestätigt. Versuche es erneut " +
      "oder blockiere Benachrichtigungen dieser Website in den Website-Einstellungen des Browsers.",
  },
  ru: {
    active: "В этом браузере ещё могут появляться уведомления от прежнего входа в аккаунт.",
    stop: "Отключить уведомления в этом браузере",
    stopped: "Уведомления в этом браузере отключены.",
    failed:
      "Браузер не подтвердил отключение уведомлений. Попробуйте ещё раз " +
      "или заблокируйте уведомления этого сайта в настройках браузера.",
  },
};

/**
 * Ends push without the account that enabled it. The server learns it from the push service.
 * `locked` holds the button back while the page enables push, and `onBusy` tells the page that push is ending.
 */
export function StopBrowserPush({
  locked = false,
  onBusy,
}: {
  locked?: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const t = copy[useLanguage().language];
  const [state, setState] = useState<"off" | "on" | "busy" | "stopped" | "failed">("off");
  const outcome = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    void findPushEndpoint().then((endpoint) => endpoint && setState("on"));
  }, []);
  useEffect(() => outcome.current?.focus(), [state]);
  async function stop() {
    setState("busy");
    onBusy?.(true);
    setState((await endBrowserPush()) ? "stopped" : "failed");
    onBusy?.(false);
  }
  if (state === "off") return null;
  if (state === "stopped")
    return (
      <p role="status" tabIndex={-1} ref={outcome}>
        {t.stopped}
      </p>
    );
  return (
    <>
      <p id="stop-push-help">{t.active}</p>
      <button
        type="button"
        disabled={locked || state === "busy"}
        aria-describedby="stop-push-help"
        onClick={() => void stop()}
      >
        {t.stop}
      </button>
      {state === "failed" && (
        <p role="alert" tabIndex={-1} ref={outcome}>
          {t.failed}
        </p>
      )}
    </>
  );
}
