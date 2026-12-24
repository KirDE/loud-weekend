// Request parameters, fragments and raw data files are capture details, not pages for readers.
export function publicPage(value: string | undefined) {
  const url = value ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !/[?#]/.test(url.href) &&
    !/\.(?:json|m?js)$/i.test(url.pathname)
    ? url.href
    : undefined;
}
