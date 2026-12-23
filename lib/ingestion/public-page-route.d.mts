export function publicOrigin(value: string): boolean;
export function publicPagePin(value: string): boolean;
export function publicLogoPin(value: string): boolean;
export function logoOrderMatches(
  origin: string,
  routes: readonly object[],
  urls: readonly string[],
): boolean;
export function pageLogo(
  routes: readonly object[],
  url: string,
): { parentPath: string; selector: string; sha256: string; contentType: "image/png" } | undefined;
export function logoProjection(url: string, sha256: string): string;
type PageRoute =
  | { url: string; format: "html" | "json" }
  | { path: string; format: "html" | "json" }
  | { prefix: string; selector: string; format?: "text" };
export function pageFormat(
  origin: string,
  routes: readonly PageRoute[],
  url: string,
): "html" | "json" | "text" | undefined;
export function prefixRoutes(
  routes: readonly PageRoute[],
  path: string,
): Extract<PageRoute, { prefix: string }>[];
