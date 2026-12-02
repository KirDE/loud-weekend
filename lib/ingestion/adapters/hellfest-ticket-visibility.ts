import type { CheerioAPI } from "cheerio";

/** Discard markup unavailable to a visitor before reading ticket evidence. */
export function removeHiddenHellfestMarkup($: CheerioAPI) {
  $("script,style,template,noscript,[hidden],[inert],[aria-hidden='true']").remove();
  $("[style]").each((_, el) => {
    const style = $(el).attr("style") ?? "";
    if (
      /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)/i.test(style) ||
      /(?:^|;)\s*opacity\s*:\s*(?:0(?:\.0*)?|\.0+)%?\s*(?:!\s*important\s*)?(?:;|$)/i.test(style)
    )
      $(el).remove();
  });
}
