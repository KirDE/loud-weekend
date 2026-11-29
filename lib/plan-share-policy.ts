import { z } from "zod";

export const planShareScope = "festival-attendance-v1";
export const planShareHeaders = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
};

const attendance = z.enum(["going", "maybe", "not-going"]);
const festivalKey = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function shareableAttendance(value: unknown) {
  const document = z.object({ attendance: z.record(z.string(), z.unknown()) }).safeParse(value);
  if (!document.success) return {};
  return Object.fromEntries(
    Object.entries(document.data.attendance).flatMap(([slug, state]) => {
      const parsed = attendance.safeParse(state);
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
