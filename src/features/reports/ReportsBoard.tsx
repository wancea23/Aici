"use client";

import dynamic from "next/dynamic";
import Form from "next/form";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AlarmClock, ChevronLeft, ChevronRight, Inbox, Search } from "lucide";
import Icon from "@/ui/Icon";
import ReportDetails, { DeadlinePill, type SaveStep } from "@/features/reports/ReportDetails";
import type { Report } from "@/features/reports/queries";
import type { Selection } from "@/features/map/ReportsMap";
import {
  categoryIcons,
  categoryLabels,
  statusColors,
  statusLabels,
  statuses,
  type Category,
  type Status,
} from "@/features/reports/validation";
import { dropUnsavedOfOthers } from "@/features/reports/unsaved-answer";
import { formatDate, howMany, timeAgo } from "@/ui/format";
import {
  boardHref,
  CODE_PATTERN,
  countFor,
  PAGE_SIZE,
  pagesFor,
  reportCode,
  type BoardFilter,
  type BoardTotals,
  type BoardView,
} from "@/features/reports/board";

// The map needs the browser, so it only renders on the client.
const ReportsMap = dynamic(() => import("@/features/map/ReportsMap"), {
  ssr: false,
  loading: () => <div className="h-full w-full animate-pulse bg-surface-container" />,
});

type Props = { reports: Report[]; totals: BoardTotals; view: BoardView; staffId: string };

// reports is the open page, totals counts every report there is.
export default function ReportsBoard({ reports, totals, view, staffId }: Props) {
  const router = useRouter();
  const [selection, setSelection] = useState<Selection>(null);
  // how the last save ended, shown over the page because the card can leave the list
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);

  // What the server last said about a report's status. It is newer than the list, until the list is read again.
  const [latest, setLatest] = useState<Record<string, { status: string; list: Report[] }>>({});
  const shown = reports.map((r) => (latest[r.id]?.list === reports ? { ...r, status: latest[r.id].status } : r));

  const pickFromMap = useCallback((id: string) => setSelection({ id, from: "map" }), []);

  useEffect(() => dropUnsavedOfOthers(staffId), [staffId]);

  // The card that was open closes and everything under it moves up, so the picked one goes to the top
  // of the list. On narrow screens the list is under the map, and a tap on a pin should not leave the map.
  useEffect(() => {
    if (!selection) return;
    if (selection.from === "map" && !window.matchMedia("(min-width: 1024px)").matches) return;
    document
      .getElementById(`r-${selection.id}`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [selection]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), notice.failed ? 15_000 : 5_000);
    return () => clearTimeout(timer);
  }, [notice]);

  function onSave(report: Report, step: SaveStep, status?: string) {
    const code = reportCode(report.id);
    if (status) setLatest((l) => ({ ...l, [report.id]: { status, list: reports } }));
    if (step === "sending") setNotice(null);
    if (step === "saved") setNotice({ text: `Salvat: sesizarea ${code}.` });
    if (step === "lost") {
      setNotice({ text: `Sesizarea ${code} nu s-a salvat. Textul e păstrat, deschide-o din nou.`, failed: true });
    }
    // After a conflict the list shows what the colleague wrote, but not with a filter on: there the
    // report may not belong any more and the open card would disappear with the text in it.
    if (step === "saved" || (step === "conflict" && !view.filter)) router.refresh();
  }

  return (
    <>
      <nav aria-label="Filtrează sesizările" className="mb-4 flex flex-wrap items-center gap-2">
        <FilterPill filter={null} view={view} count={countFor(null, totals)}>
          Toate
        </FilterPill>
        {statuses.map((s) => (
          <FilterPill key={s} filter={s} view={view} count={totals[s]}>
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: statusColors[s] }} />
            {statusLabels[s]}
          </FilterPill>
        ))}
        {(totals.overdue > 0 || view.filter === "overdue") && (
          <FilterPill filter="overdue" view={view} count={totals.overdue}>
            <Icon node={AlarmClock} className="h-4 w-4 text-error" />
            Termen depășit
          </FilterPill>
        )}
        <CodeSearch key={view.code} code={view.code} />
      </nav>

      <div className="grid grid-cols-1 gap-6 lg:h-[calc(100vh-10.5rem)] lg:min-h-[28rem] lg:grid-cols-5">
        <div className="isolate h-80 overflow-hidden rounded-xl border border-outline-variant/60 bg-surface-container-lowest shadow-sm lg:col-span-3 lg:h-full">
          <ReportsMap reports={reports} selection={selection} onPick={pickFromMap} />
        </div>

        {reports.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-outline-variant py-12 text-center text-outline lg:col-span-2">
            <Icon node={Inbox} className="h-8 w-8" />
            <p className="font-body-sm text-body-sm text-on-surface-variant">
              {view.code
                ? `Nicio sesizare cu codul ${view.code}.`
                : view.filter
                  ? "Nicio sesizare aici."
                  : "Nicio sesizare încă."}
            </p>
          </div>
        ) : (
          // the key starts every page from the top of the list
          <ul key={boardHref(view)} className="space-y-3 lg:col-span-2 lg:overflow-y-auto lg:p-1">
            {shown.map((r) => (
              // the margin is for the sticky top bar, taller on phones where it holds the menu
              <li key={r.id} id={`r-${r.id}`} className="scroll-mt-32 lg:scroll-mt-1">
                <button
                  type="button"
                  onClick={() => setSelection({ id: r.id, from: "list" })}
                  aria-expanded={selection?.id === r.id}
                  className={
                    "flex w-full gap-3 rounded-xl border bg-surface-container-lowest p-2.5 text-left transition-[border-color,box-shadow] duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 " +
                    (selection?.id === r.id
                      ? "border-primary shadow-md ring-2 ring-primary/15"
                      : "border-outline-variant/60 shadow-sm hover:border-outline hover:shadow-md")
                  }
                >
                  <img
                    src={`/api/media/${r.id}`}
                    alt=""
                    loading="lazy"
                    className="h-[84px] w-[84px] flex-none rounded-lg bg-surface-container object-cover"
                  />
                  <span className="block min-w-0 flex-1 py-0.5 pr-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2 font-label-lg text-label-lg text-on-surface">
                        <CategoryBadge category={r.category} status={r.status} />
                        <span className="truncate">
                          {categoryLabels[r.category as Category] ?? r.category}
                        </span>
                      </span>
                      <time
                        dateTime={r.created_at}
                        title={formatDate(r.created_at)}
                        suppressHydrationWarning
                        className="flex-none text-xs text-on-surface-variant"
                      >
                        {timeAgo(r.created_at)}
                      </time>
                    </span>
                    <span className="mt-1.5 flex flex-wrap gap-1">
                      <StatusPill status={r.status} />
                      <DeadlinePill createdAt={r.created_at} status={r.status} />
                      {r.members.length > 0 && (
                        <span className="rounded-full bg-inverse-surface px-2 py-0.5 text-xs font-medium text-inverse-on-surface">
                          {howMany(r.members.length + 1, "sesizări")}
                        </span>
                      )}
                      <span className="px-1 py-0.5 font-mono text-xs text-on-surface-variant">{reportCode(r.id)}</span>
                    </span>
                    {r.description && (
                      <span className="mt-1 line-clamp-1 break-words font-body-sm text-body-sm leading-snug text-on-surface-variant">
                        {r.description}
                      </span>
                    )}
                  </span>
                </button>
                {selection?.id === r.id && <ReportDetails report={r} staffId={staffId} onSave={onSave} />}
              </li>
            ))}
            {!view.code && <Pager view={view} count={countFor(view.filter, totals)} />}
          </ul>
        )}
      </div>

      <div role="status" className="pointer-events-none fixed inset-x-4 bottom-4 z-40 flex justify-center">
        {notice && (
          <p
            className={`rounded-full px-5 py-2.5 font-label-lg text-label-lg shadow-lg ${
              notice.failed ? "bg-error-container text-on-error-container" : "bg-inverse-surface text-inverse-on-surface"
            }`}
          >
            {notice.text}
          </p>
        )}
      </div>
    </>
  );
}

// Shows only some of the reports, with how many there are in all. No prefetch, every one of these
// would otherwise ask the server for a page nobody opened yet.
function FilterPill({ filter, view, count, children }: { filter: BoardFilter | null; view: BoardView; count: number; children: React.ReactNode }) {
  const active = view.filter === filter && !view.code;
  return (
    <Link
      href={boardHref({ filter, page: 1 })}
      prefetch={false}
      aria-current={active ? "true" : undefined}
      className={`inline-flex h-8 items-center gap-2 rounded-full border bg-surface-container-lowest px-3 font-label-lg text-label-lg text-on-surface transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
        active ? "border-primary ring-1 ring-primary" : "border-outline-variant/60 hover:border-outline"
      }`}
    >
      {children}
      <span className="font-mono text-on-surface-variant">{count}</span>
    </Link>
  );
}

// Finds the report whose code a citizen names.
function CodeSearch({ code }: { code?: string }) {
  return (
    <Form action="/dashboard" prefetch={false} role="search" className="relative">
      <input
        name="code"
        required
        defaultValue={code}
        pattern={CODE_PATTERN}
        title="Codul are 8 litere și cifre, de exemplu 72d91f04"
        aria-label="Caută după codul sesizării"
        placeholder="Cod sesizare"
        autoComplete="off"
        className="h-8 w-40 rounded-full border border-outline-variant/60 bg-surface-container-lowest pl-3 pr-9 font-body-sm text-body-sm text-on-surface outline-none placeholder:text-on-surface-variant hover:border-outline focus:border-primary focus:ring-1 focus:ring-primary"
      />
      <button
        type="submit"
        aria-label="Caută"
        className="absolute right-0 top-0 grid h-8 w-9 place-items-center rounded-full text-on-surface-variant hover:text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <Icon node={Search} className="h-4 w-4" />
      </button>
    </Form>
  );
}

// The last row of the list, only when the reports don't fit on one page.
function Pager({ view, count }: { view: BoardView; count: number }) {
  const pages = pagesFor(count);
  if (pages === 1) return null;
  const first = (view.page - 1) * PAGE_SIZE + 1;
  // the overdue filter starts with the oldest
  const [before, after] = view.filter === "overdue" ? ["Mai vechi", "Mai noi"] : ["Mai noi", "Mai vechi"];
  return (
    <li>
      <nav aria-label="Paginile listei" className="flex items-center justify-between gap-3">
        <PageLink view={view} page={view.page - 1} pages={pages}>
          <Icon node={ChevronLeft} className="h-4 w-4" />
          {before}
        </PageLink>
        <span className="text-center font-body-sm text-body-sm text-on-surface-variant">
          {first}–{Math.min(first + PAGE_SIZE - 1, count)} din {count}
        </span>
        <PageLink view={view} page={view.page + 1} pages={pages}>
          {after}
          <Icon node={ChevronRight} className="h-4 w-4" />
        </PageLink>
      </nav>
    </li>
  );
}

// Nothing to press at either end, but the space stays, so the text in the middle doesn't move.
function PageLink({ view, page, pages, children }: { view: BoardView; page: number; pages: number; children: React.ReactNode }) {
  const look = "inline-flex h-9 items-center gap-1 rounded-full border border-outline-variant/60 px-3 font-label-lg text-label-lg";
  if (page < 1 || page > pages) {
    return (
      <span aria-hidden="true" className={`${look} invisible`}>
        {children}
      </span>
    );
  }
  return (
    <Link
      href={boardHref({ ...view, page })}
      prefetch={false}
      className={`${look} bg-surface-container-lowest text-primary transition-colors hover:border-outline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40`}
    >
      {children}
    </Link>
  );
}

// Same icon and color as the report's pin on the map.
function CategoryBadge({ category, status }: { category: string; status: string }) {
  const node = categoryIcons[category as Category] ?? categoryIcons.altul;
  return (
    <span
      className="grid h-7 w-7 flex-none place-items-center rounded-full text-white shadow-sm"
      style={{ backgroundColor: statusColors[status as Status] ?? "#64748b" }}
    >
      <Icon node={node} className="h-4 w-4" />
    </span>
  );
}

// The status with its map color as a dot, readable in both themes.
function StatusPill({ status }: { status: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-container px-2 py-0.5 text-xs font-medium text-on-surface">
      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: statusColors[status as Status] ?? "#64748b" }} />
      {statusLabels[status as Status] ?? status}
    </span>
  );
}
