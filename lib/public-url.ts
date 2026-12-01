export const SITE_ORIGIN = "https://loudweekend.eu";

export function canonicalPath(path: string) {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

export function absolutePublicUrl(path: string) {
  return `${SITE_ORIGIN}${process.env.NEXT_PUBLIC_BASE_PATH || ""}${canonicalPath(path)}`;
}
