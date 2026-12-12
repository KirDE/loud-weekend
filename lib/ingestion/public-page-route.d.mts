export function publicOrigin(value: string): boolean;
export function publicPagePin(value: string): boolean;
export function pageFormat(
  origin: string,
  routes: readonly (
    { url: string; format: string } | { path: string; format: string } | { prefix: string }
  )[],
  url: string,
): "html" | "json" | undefined;
