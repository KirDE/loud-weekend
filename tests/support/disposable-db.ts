// This integration test mutates its database. Never let a remote or ambiguous
// connection string through, even when its database name contains "test".
export function requireLocalDisposableDatabase(
  databaseUrl: string | undefined,
  variable = "DATABASE_URL",
): string {
  const message = `Local disposable test/integration ${variable} required`;
  if (!databaseUrl) throw new Error(message);
  const target = new URL(databaseUrl);
  const name = decodeURIComponent(target.pathname.slice(1));
  if (
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    !["localhost", "127.0.0.1", "::1", "[::1]"].includes(target.hostname) ||
    target.searchParams.has("host") ||
    target.searchParams.has("hostaddr") ||
    !/^[a-zA-Z0-9_-]+$/.test(name) ||
    !/(?:test|integration)/i.test(name)
  ) {
    throw new Error(message);
  }
  return name;
}
