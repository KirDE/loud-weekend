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
export function pageFormat(
  origin: string,
  routes: readonly (
    { url: string; format: string } | { path: string; format: string } | { prefix: string }
  )[],
  url: string,
): "html" | "json" | undefined;
