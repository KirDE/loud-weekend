import type { Festival } from "../domain/festival.ts";

export function festivalMonth(item: Festival) {
  return item.startDate?.slice(5, 7);
}
