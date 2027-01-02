import { z } from "zod";

export const planShareScope = "festival-attendance-v2";
export const planShareSlug = /^plan[12]-[A-Za-z0-9_-]{24}$/;
export const planShareHeaders = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  // Other sites never receive the link. "no-referrer" would also hide the origin, which the account forms need.
  "Referrer-Policy": "same-origin",
};

const attendance = z.enum(["going", "maybe", "not-going"]);
const festivalKey = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Links and calendar feeds are read without sign-in, so each read uses only this many choices. */
const maximumPlanChoices = 1000;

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

/** Owners of older `plan1-` links were told that their attendance for other seasons stays private. */
export const sharesEverySeason = (slug: string) => slug.startsWith("plan2-");

export const maximumPlanShareAgeMs = 30 * 24 * 60 * 60 * 1000;

export function activePlanShare(
  link: { slug: string; expiresAt: Date | null },
  now: Date,
): boolean {
  return planShareSlug.test(link.slug) && Boolean(link.expiresAt && link.expiresAt > now);
}
