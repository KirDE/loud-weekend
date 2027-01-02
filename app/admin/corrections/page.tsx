import { redirect } from "next/navigation";
import { CorrectionQueue } from "@/components/CorrectionQueue";
import { currentAdmin } from "@/lib/admin-access";
import { database } from "@/lib/database";

export const dynamic = "force-dynamic";
export const metadata = { title: "Correction reports", robots: { index: false } };

export default async function CorrectionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await currentAdmin())) redirect("/?admin=forbidden");
  const params = await searchParams;
  const reviewed = params.view === "reviewed";
  const requestedPage =
    typeof params.page === "string" && /^[1-9][0-9]{0,8}$/.test(params.page)
      ? Number(params.page)
      : 1;
  const listed = database.orm.public.CorrectionReport.where(({ status }) =>
    reviewed ? status.neq("PENDING") : status.eq("PENDING"),
  );
  const pageSize = 25;
  const { count } = await listed.aggregate((reports) => ({ count: reports.count() }));
  const lastPage = Math.max(1, Math.ceil(count / pageSize));
  const page = Math.min(requestedPage, lastPage);
  const reports = await listed
    .orderBy([(report) => report.submittedAt.desc(), (report) => report.id.asc()])
    .offset((page - 1) * pageSize)
    .limit(pageSize)
    .select(
      "id",
      "targetName",
      "editionYear",
      "kind",
      "sourceUrl",
      "notes",
      "status",
      "submittedAt",
      "reviewedAt",
      "reviewerId",
    )
    .all();
  return (
    <CorrectionQueue
      reviewed={reviewed}
      page={page}
      lastPage={lastPage}
      reports={reports.map((report) => ({
        ...report,
        submittedAt: report.submittedAt.toISOString(),
        reviewedAt: report.reviewedAt?.toISOString() ?? null,
      }))}
    />
  );
}
