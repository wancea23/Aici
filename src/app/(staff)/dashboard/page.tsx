import { redirect } from "next/navigation";
import ReportsBoard from "@/features/reports/ReportsBoard";
import StaffShell from "@/features/staff/StaffShell";
import { boardHref, countFor, pagesFor, readBoardView } from "@/features/reports/board";
import { countReports, listReports } from "@/features/reports/queries";
import { requireStaffPage } from "@/features/staff/dal";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function Panou({ searchParams }: Props) {
  const { user } = await requireStaffPage("/dashboard");
  const view = readBoardView(await searchParams);
  const [totals, reports] = await Promise.all([countReports(), listReports(view)]);

  // Past the end, for example after closing the only report on the last page.
  const pages = pagesFor(countFor(view.filter, totals));
  if (view.page > pages) redirect(boardHref({ ...view, page: pages }));

  return (
    <StaffShell user={user} title="Panou primărie">
      <ReportsBoard reports={reports} totals={totals} view={view} staffId={user.id} />
    </StaffShell>
  );
}
