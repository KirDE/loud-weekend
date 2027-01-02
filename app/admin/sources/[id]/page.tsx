import { notFound, redirect } from "next/navigation";
import { SourceDetail } from "@/components/SourceDetail";
import { currentAdmin } from "@/lib/admin-access";
import { database } from "@/lib/database";
import { readSourceDetail } from "@/lib/ingestion/source-detail";

export const dynamic = "force-dynamic";
export const metadata = { title: "Source", robots: { index: false } };

export default async function SourcePage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await currentAdmin())) redirect("/?admin=forbidden");
  const source = await readSourceDetail(database, (await params).id);
  if (!source) notFound();
  return <SourceDetail source={source} />;
}
