import { z } from "zod";

export const planShareScope = "festival-attendance-v1";
export const planShareHeaders = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

const attendance = z.enum(["going", "maybe", "not-going"]);
const festivalKey = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Links and calendar feeds are read without sign-in, so each read uses only this many choices. */
export const maximumPlanChoices = 1000;

// z.record() would check every entry of a large document before it can be cut.
const plan = z.object({
  attendance: z.custom<Record<string, unknown>>(
    (entries) => Boolean(entries) && typeof entries === "object" && !Array.isArray(entries),
  ),
});

export function shareableAttendance(value: unknown) {
  const document = plan.safeParse(value);
  if (!document.success) return {};
  const stored = document.data.attendance;
  return Object.fromEntries(
    Object.keys(stored)
      .slice(0, maximumPlanChoices)
      .flatMap((slug) => {
        const parsed = attendance.safeParse(stored[slug]);
        return slug.length <= 120 && festivalKey.test(slug) && parsed.success
          ? [[slug, parsed.data] as const]
          : [];
      }),
  );
}

export const maximumPlanShareAgeMs = 30 * 24 * 60 * 60 * 1000;

export function activePlanShare(
  link: { slug: string; expiresAt: Date | null },
  now: Date,
): boolean {
  return (
    /^plan1-[A-Za-z0-9_-]{24}$/.test(link.slug) && Boolean(link.expiresAt && link.expiresAt > now)
  );
}
