import { statuses, type Status } from "@/features/reports/validation";

// What the city hall panel shows, kept in its address: /dashboard?status=nou&page=2, or ?code=72d91f04
// for one report. So a refresh, the back button or a link sent to a colleague opens the same reports.

// Groups on one page.
export const PAGE_SIZE = 50;

export type BoardFilter = Status | "overdue";
export type BoardView = { filter: BoardFilter | null; page: number; code?: string };

// How many groups there are in all, not only on the open page.
export type BoardTotals = Record<BoardFilter, number>;

const filters: readonly string[] = [...statuses, "overdue"];

// The start of a report's id. The citizen gets it after sending and can name it at the city hall.
export function reportCode(id: string) {
  return id.slice(0, 8);
}

// What the search box accepts: the code, also pasted with the # the profile shows before it.
export const CODE_PATTERN = "\\s*#?[0-9a-fA-F]{8}\\s*";

// The address can be typed by hand: an unknown status shows everything, a bad page is the first.
export function readBoardView(params: Record<string, string | string[] | undefined>): BoardView {
  const { status, page, code } = params;
  if (typeof code === "string" && new RegExp(`^${CODE_PATTERN}$`).test(code)) {
    return { filter: null, page: 1, code: code.trim().replace("#", "").toLowerCase() };
  }
  return {
    filter: typeof status === "string" && filters.includes(status) ? (status as BoardFilter) : null,
    page: typeof page === "string" && /^[1-9]\d{0,5}$/.test(page) ? Number(page) : 1,
  };
}

export function boardHref({ filter, page, code }: BoardView) {
  const params = new URLSearchParams();
  if (code) params.set("code", code);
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
