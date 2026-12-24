/** Read a JSON request body, but keep at most maxBytes of it. Unreadable JSON has no value. */
export async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<{ value?: unknown; tooLarge?: boolean }> {
  const reader = request.body?.getReader();
  if (!reader) return {};
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let body = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) return { tooLarge: true };
      body += decoder.decode(chunk.value, { stream: true });
    }
    return { value: JSON.parse(body + decoder.decode()) };
  } catch {
    return {};
  } finally {
    // An unread rest would stall the next request on a reused connection. Read it without keeping it.
    while (!(await reader.read().catch(() => ({ done: true }))).done);
  }
}

/** Any visitor can call these routes, and their documented input stays far below this size. */
export async function readSmallJson(request: Request) {
  return (await readBoundedJson(request, 32 * 1024)).value;
}
