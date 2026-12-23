import { load } from "cheerio";

/** An ordinary parser module used to prove that programs can bundle Cheerio code. */
export function parsePlace(html: string, year: number) {
  const $ = load(html);
  const [latitude, longitude] = $("address").attr("data-point")!.split(",").map(Number);
  if (!$("h1").text().includes(String(year))) return null;
  return { name: $("address").text().trim(), latitude, longitude };
}
