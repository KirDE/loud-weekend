// Interpret the registered pattern as data. Never execute a source-supplied regular expression.
export function registeredFollowRoute(pattern, year) {
  if (typeof pattern !== "string" || pattern.length > 256) return;
  const parsed = /^\^(\/[a-zA-Z0-9_~-]+(?:\/[a-zA-Z0-9_~-]+)*)(\\d\+)?(\/\??)?\$$/u.exec(pattern);
  if (!parsed || !parsed[1].split(/\D+/u).includes(String(year))) return;
  const [, prefix, digits, slash] = parsed;
  return (pathname) => {
    if (!pathname.toLowerCase().startsWith(prefix.toLowerCase())) return false;
    let tail = pathname.slice(prefix.length);
    if (tail.endsWith("/") && slash) tail = tail.slice(0, -1);
    else if (slash === "/") return false;
    return digits ? /^\d+$/u.test(tail) : tail === "";
  };
}
