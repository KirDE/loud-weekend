export const SITE_ORIGIN = "https://loudweekend.eu";

export function canonicalPath(path: string) {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return normalized.endsWith("/") ? normalized : `${normalized}/`;
}

/** The address of a file, which has no slash at its end. */
export function absoluteFileUrl(path: string) {
  return `${SITE_ORIGIN}${process.env.NEXT_PUBLIC_BASE_PATH || ""}${path}`;
}

export function absolutePublicUrl(path: string) {
  return absoluteFileUrl(canonicalPath(path));
}
