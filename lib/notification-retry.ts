const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
/** With waits of 2, 4, 8, 16, 32 and then 60 minutes, attempt 29 comes about 24 hours after the first. */
const outageAttempts = 29;
const refusedAttempts = 5;
/** Request timeout, too early and too many requests are temporary, unlike the other 4xx answers. */
const temporaryStatuses = [408, 425, 429];

/** The message is stored and shown to the user: pass a fixed text, never a cause that can quote the URL. */
export class ProviderError extends Error {
  readonly response?: Response;

  constructor(message: string, response?: Response) {
    super(message);
    this.response = response;
  }
}

export function retryAfterMs(header: string | null | undefined, now: number) {
  if (!header) return 0;
  const seconds = Number(header);
  const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Math.min(Math.max(wait || 0, 0), 24 * hourMs);
}

export function retryPlan({ response }: ProviderError, attempts: number, now = Date.now()) {
  const refused =
    response !== undefined && response.status < 500 && !temporaryStatuses.includes(response.status);
  const requestedWait = retryAfterMs(response?.headers.get("retry-after"), now);
  const wait = Math.max(Math.min(2 ** attempts * minuteMs, hourMs), requestedWait);
  return {
    exhausted: attempts >= (refused ? refusedAttempts : outageAttempts),
    nextAttemptAt: new Date(now + wait),
    /** The provider asked to slow down: its other deliveries wait too, 10 seconds if it names no time. */
    pauseUntil:
      !refused && (response?.status === 429 || requestedWait)
        ? new Date(now + Math.max(requestedWait || 10_000, 1000))
        : undefined,
  };
}
