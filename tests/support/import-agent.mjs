import { eventPrompt } from "../../lib/ingestion/import-event-instructions.ts";

/** The reply of the live release to a receiver that asks for one event. */
export function agentReply(url, state = { ready: true }) {
  const { event, runbook, lineupTool } = Object.fromEntries(url.searchParams);
  return Response.json({
    ...state,
    ...(state.ready && {
      instructions: eventPrompt(JSON.parse(event), runbook, lineupTool === "true"),
    }),
  });
}
