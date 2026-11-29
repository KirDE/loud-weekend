import { readSharedPlan } from "@/lib/plan-share";
import { planShareHeaders } from "@/lib/plan-share-policy";

export async function GET(_: Request, context: { params: Promise<{ slug: string }> }) {
  const plan = await readSharedPlan((await context.params).slug);
  return plan
    ? Response.json(plan, { headers: planShareHeaders })
    : Response.json({ error: "Share link not found." }, { status: 404, headers: planShareHeaders });
}
