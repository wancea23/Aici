import { statuses, type Status } from "@/features/reports/validation";

// What the city hall panel shows, kept in its address: /dashboard?status=nou&page=2. So a refresh,
// the back button or a link sent to a colleague opens the same reports.

// Groups on one page.
export const PAGE_SIZE = 50;

export type BoardFilter = Status | "overdue";
export type BoardView = { filter: BoardFilter | null; page: number };

// How many groups there are in all, not only on the open page.
export type BoardTotals = Record<BoardFilter, number>;

const filters: readonly string[] = [...statuses, "overdue"];

// The address can be typed by hand: an unknown status shows everything, a bad page is the first.
export function readBoardView(params: Record<string, string | string[] | undefined>): BoardView {
  const { status, page } = params;
  return {
    filter: typeof status === "string" && filters.includes(status) ? (status as BoardFilter) : null,
    page: typeof page === "string" && /^[1-9]\d{0,5}$/.test(page) ? Number(page) : 1,
  };
}

export function boardHref({ filter, page }: BoardView) {
  const params = new URLSearchParams();
  if (filter) params.set("status", filter);
  if (page > 1) params.set("page", String(page));
  const query = params.toString();
  return query ? `/dashboard?${query}` : "/dashboard";
}

// Overdue is not a status, those reports are already counted as new or in progress.
export function countFor(filter: BoardFilter | null, totals: BoardTotals) {
  return filter ? totals[filter] : statuses.reduce((sum, status) => sum + totals[status], 0);
}

export function pagesFor(count: number) {
  return Math.max(1, Math.ceil(count / PAGE_SIZE));
}
