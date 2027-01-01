import * as maplibregl from "maplibre-gl";
import { ArrowLeft, ChevronLeft, ChevronRight, createElement, ExternalLink, MapPin, X, type IconNode } from "lucide";
import type { MapReport } from "@/features/map/ReportsMap";
import { spotSummary, type Spot } from "@/features/map/spots";
import { formatCoords, googleMapsUrl } from "@/features/reports/location";
import {
  categoryIcons,
  categoryLabels,
  statusColors,
  statusInk,
  statusLabels,
  type Category,
  type Status,
} from "@/features/reports/validation";
import { formatDate, howMany, timeAgo } from "@/ui/format";

// A big duplicate group would otherwise fill the popup and load every photo at once.
const maxThumbs = 8;

// A crowded spot's list is drawn this many rows at a time, more come while scrolling.
const rowStep = 30;

const singlePinOffsets: maplibregl.Offset = {
  center: [0, -25],
  top: [0, 4],
  "top-left": [0, 4],
  "top-right": [0, 4],
  bottom: [0, -54],
  "bottom-left": [0, -54],
  "bottom-right": [0, -54],
  left: [22, -25],
  right: [-22, -25],
};

const stackPinOffsets: maplibregl.Offset = {
  center: [0, -28],
  top: [0, 6],
  "top-left": [0, 6],
  "top-right": [0, 6],
  bottom: [0, -56],
  "bottom-left": [0, -56],
  "bottom-right": [0, -56],
  left: [26, -28],
  right: [-26, -28],
};

export type StackPopupController = {
  popup: maplibregl.Popup;
  openList: () => void;
  openDetail: (reportId: string) => void;
  setSelectedId: (reportId: string | null) => void;
};

type StackPopupOptions = {
  spot: Spot<MapReport>;
  map: maplibregl.Map;
  pin: HTMLElement;
  photos: boolean;
  approximate: boolean;
  onPick: (id: string) => void;
  getSelectedId: () => string | null;
  onOpenChange?: (open: boolean) => void;
};

type BuiltList = {
  status: string | null;
  header: HTMLElement;
  listEl: HTMLElement;
  rows: Map<string, HTMLElement>;
  scrollTop: number;
};

export function categoryIcon(category: string, attrs: Record<string, string | number>) {
  return createElement(categoryIcons[category as Category] ?? categoryIcons.altul, attrs);
}

function uiIcon(node: IconNode, attrs: Record<string, string | number>) {
  return createElement(node, attrs);
}

// The pins of the public map come without their descriptions, so search engines never get them with
// the page. All of them are asked for once, when the first card opens. After a failure the next card
// asks again.
let publicDescriptions: Promise<Record<string, string>> | null = null;

function loadPublicDescriptions() {
  if (!publicDescriptions) {
    publicDescriptions = fetch("/api/reports/descriptions").then((res) => {
      if (!res.ok) throw new Error(`descriptions: ${res.status}`);
      return res.json();
    });
    publicDescriptions.catch(() => (publicDescriptions = null));
  }
  return publicDescriptions;
}

// Hands over the report's description: at once if it came with the pin (staff), or when it arrives.
// Without a description nothing is called.
function withDescription(r: MapReport, show: (text: string) => void, failed?: () => void) {
  if (r.description !== undefined) {
    if (r.description) show(r.description);
    return;
  }
  loadPublicDescriptions().then(
    (texts) => texts[r.id] && show(texts[r.id]),
    () => failed?.()
  );
}

// Single-report popup: filled on first open so photos only load when someone inspects the pin.
// Defaults to approximate=true (fail-closed) so public map popups never show exact coordinates.
export function createReportPopup(
  r: MapReport,
  map: maplibregl.Map,
  pin: HTMLElement,
  photos: boolean,
  approximate = true
) {
  const card = new maplibregl.Popup({
    maxWidth: "none",
    closeButton: false,
    focusAfterOpen: false,
    offset: singlePinOffsets,
  });
  const grown = () => ensurePopupInView(map, card);
  card.once("open", () =>
    card.setDOMContent(photos ? photoCard(r, "w-64", approximate, grown) : publicCard(r, "w-64"))
  );
  card.on("open", grown);
  card.on("close", () => focusPin(pin));
  return card;
}

// Multi-report popup for pins that share the exact same coordinates: opens a scannable,
// status-filterable list and drills smoothly into any report's full card with prev/next stepping.
export function createStackPopup({
  spot,
  map,
  pin,
  photos,
  approximate,
  onPick,
  getSelectedId,
  onOpenChange,
}: StackPopupOptions): StackPopupController {
  const summary = spotSummary(spot.reports);
  let view: "list" | "detail" = "list";
  let activeStatus: string | null = null;
  let activeReportId: string | null = null;
  let selectedId: string | null = getSelectedId();
  let mounted = false;
  // the list as it was last drawn, for one status filter
  let built: BuiltList | null = null;

  const root = document.createElement("div");
  root.className = "report-stack-popup w-[min(296px,calc(100vw-32px))] bg-white text-slate-900";
  root.tabIndex = -1;

  const popup = new maplibregl.Popup({
    maxWidth: "none",
    closeButton: false,
    focusAfterOpen: false,
    offset: stackPinOffsets,
  });

  const grown = () => ensurePopupInView(map, popup);

  const filteredReports = () =>
    activeStatus ? spot.reports.filter((r) => r.status === activeStatus) : spot.reports;

  const maxListHeight = () => {
    const h = map.getContainer().clientHeight || 500;
    return Math.max(132, Math.min(256, h - 180));
  };

  function closePopup(e?: Event) {
    e?.stopPropagation();
    popup.remove();
  }

  function stepDetail(delta: number) {
    const list = filteredReports();
    if (list.length <= 1 || !activeReportId) return;
    const idx = list.findIndex((r) => r.id === activeReportId);
    if (idx === -1) return;
    const next = list[(idx + delta + list.length) % list.length];
    activeReportId = next.id;
    selectedId = next.id;
    onPick(next.id);
    render();
  }

  root.addEventListener("keydown", (e) => {
    if (view !== "detail") return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepDetail(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepDetail(1);
    }
  });

  function render() {
    // The pressed button is usually gone after this, or loses the focus while the list is put back,
    // so the keyboard gets a new place in the card.
    const focused = root.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const action = focused?.dataset.stackAction;

    const list = filteredReports();
    const idx = view === "detail" ? list.findIndex((r) => r.id === activeReportId) : -1;
    if (idx === -1) {
      view = "list";
      showList();
    } else {
      renderDetail(list, idx);
    }

    if (focused && document.activeElement !== focused) {
      const next =
        view === "detail"
          ? root.querySelector<HTMLElement>(`[data-stack-action="${action ?? "back"}"]`)
          : action === "back"
            ? built?.rows.get(activeReportId ?? "")
            : root.querySelector<HTMLElement>("[aria-pressed=true]");
      (next ?? root).focus({ preventScroll: true });
    }
    if (popup.isOpen()) ensurePopupInView(map, popup);
  }

  // Coming back from a report shows the same list again. A new one would ask for all its photos again.
  function showList() {
    if (built?.status !== activeStatus) built = buildList();
    markRows();
    root.replaceChildren(built.header, built.listEl);
    built.listEl.style.maxHeight = `${maxListHeight()}px`;
    built.listEl.scrollTop = built.scrollTop;
  }

  function markRows() {
    for (const [id, row] of built?.rows ?? []) row.className = rowClass(id === selectedId || id === activeReportId);
  }

  function buildList(): BuiltList {
    const list = filteredReports();
    const rows = new Map<string, HTMLElement>();

    // Header
    const header = document.createElement("div");
    header.className = "border-b border-slate-100 bg-slate-50/95 px-3.5 py-2.5";

    const topRow = document.createElement("div");
    topRow.className = "flex items-start justify-between gap-2";

    const headingWrap = document.createElement("div");
    headingWrap.className = "min-w-0";
    headingWrap.append(
      line("text-[14px] font-semibold leading-tight text-slate-900", `${howMany(spot.reports.length, "sesizări")} aici`)
    );
    if (approximate) {
      headingWrap.append(line("mt-0.5 text-[11px] leading-tight text-slate-500", "Locație aproximativă, cam 100 m"));
    } else {
      headingWrap.append(
        line("mt-0.5 font-mono text-[11px] leading-tight text-slate-500", formatCoords(spot.lat, spot.lng))
      );
    }

    const closeBtn = iconButton("Închide", closePopup, "-mr-1 -mt-0.5 h-7 w-7 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700");
    closeBtn.append(uiIcon(X, { class: "h-4 w-4" }));
    topRow.append(headingWrap, closeBtn);
    header.append(topRow);

    // Inline status filter pills only when reports at this spot have mixed statuses.
    if (summary.statusCounts.length >= 2) {
      const filters = document.createElement("div");
      filters.className = "mt-2 flex flex-wrap gap-1";
      filters.setAttribute("role", "group");
      filters.setAttribute("aria-label", "Filtrează după stare");

      filters.append(
        filterChip("Toate", spot.reports.length, null, activeStatus === null, (e) => {
          e.stopPropagation();
          activeStatus = null;
          render();
        })
      );

      for (const { status, count } of summary.statusCounts) {
        const label = statusLabels[status as Status] ?? status;
        const color = statusColors[status as Status] ?? "#64748b";
        filters.append(
          filterChip(label, count, color, activeStatus === status, (e) => {
            e.stopPropagation();
            activeStatus = activeStatus === status ? null : status;
            render();
          })
        );
      }
      header.append(filters);
    }

    // Scrollable report rows
    const listEl = document.createElement("div");
    listEl.className = "report-stack-list divide-y divide-slate-100 overflow-y-auto";
    // Keep trackpad/mouse-wheel scrolling inside the list instead of zooming the map.
    listEl.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    listEl.addEventListener(
      "touchmove",
      (e) => {
        if (listEl.scrollHeight > listEl.clientHeight) e.stopPropagation();
      },
      { passive: true }
    );

    const addRow = (r: MapReport) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = rowClass(r.id === selectedId || r.id === activeReportId);

      const color = statusColors[r.status as Status] ?? "#64748b";
      const ink = statusInk[r.status as Status] ?? "#475569";

      // Leading visual: thumbnail for staff/details, category icon badge for public view.
      if (photos) {
        const thumbWrap = document.createElement("div");
        thumbWrap.className = "relative h-10 w-10 flex-none";
        const img = document.createElement("img");
        // before src, or the browser may start the download first
        img.loading = "lazy";
        img.src = `/api/media/${r.id}`;
        img.alt = "";
        img.className = "h-10 w-10 rounded-lg bg-slate-100 object-cover";
        const dot = document.createElement("span");
        dot.className = "absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white";
        dot.style.backgroundColor = color;
        thumbWrap.append(img, dot);
        row.append(thumbWrap);
      } else {
        const badge = document.createElement("div");
        badge.className = "grid h-9 w-9 flex-none place-items-center rounded-full";
        badge.style.backgroundColor = `${color}1c`;
        badge.style.color = color;
        badge.append(categoryIcon(r.category, { class: "h-[18px] w-[18px]" }));
        row.append(badge);
      }

      const body = document.createElement("div");
      body.className = "min-w-0 flex-1";

      const titleRow = document.createElement("div");
      titleRow.className = "flex items-center justify-between gap-1.5";
      const cat = line(
        "truncate text-[13px] font-semibold leading-tight text-slate-900",
        categoryLabels[r.category as Category] ?? r.category
      );
      titleRow.append(cat);

      const total = reportTotalCount(r);
      if (total > 1) {
        const dup = line(
          "flex-none rounded-full bg-slate-900 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white",
          `×${total}`
        );
        dup.title = `Raportată de ${howMany(total, "ori")}`;
        titleRow.append(dup);
      }

      const meta = document.createElement("div");
      meta.className = "mt-1 flex items-center gap-2 text-[11px] leading-none";

      const statusEl = document.createElement("span");
      statusEl.className = "inline-flex flex-none items-center gap-1 font-medium";
      statusEl.style.color = ink;
      const dot = document.createElement("span");
      dot.className = "h-1.5 w-1.5 rounded-full";
      dot.style.backgroundColor = color;
      statusEl.append(dot, document.createTextNode(statusLabels[r.status as Status] ?? r.status));

      const when = document.createElement("span");
      when.className = "truncate text-slate-500";
      when.textContent = timeAgo(r.created_at);
      when.title = formatDate(r.created_at);

      meta.append(statusEl, when);
      body.append(titleRow, meta);

      if (photos) {
        withDescription(r, (text) => {
          body.append(line("mt-1 line-clamp-1 text-xs leading-snug text-slate-500", text));
          grown();
        });
      }

      const chevron = uiIcon(ChevronRight, {
        class: "h-4 w-4 flex-none text-slate-400 transition-transform group-hover:translate-x-0.5 group-hover:text-slate-600",
      });

      row.append(body, chevron);
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        if (built) built.scrollTop = listEl.scrollTop;
        activeReportId = r.id;
        selectedId = r.id;
        view = "detail";
        onPick(r.id);
        render();
      });

      rows.set(r.id, row);
      listEl.append(row);
    };

    const addRows = () => list.slice(rows.size, rows.size + rowStep).forEach(addRow);
    addRows();
    listEl.addEventListener(
      "scroll",
      () => {
        if (listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 400) addRows();
      },
      { passive: true }
    );

    return { status: activeStatus, header, listEl, rows, scrollTop: 0 };
  }

  function renderDetail(list: MapReport[], idx: number) {
    const report = list[idx];
    const frag = document.createDocumentFragment();

    // Compact top navigation bar: Back to list + stepper + close
    const nav = document.createElement("div");
    nav.className =
      "sticky top-0 z-10 flex items-center justify-between gap-1.5 border-b border-slate-100 bg-slate-50/95 px-2.5 py-2";

    const back = document.createElement("button");
    back.type = "button";
    back.dataset.stackAction = "back";
    back.className =
      "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200/70 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700/50";
    back.append(uiIcon(ArrowLeft, { class: "h-3.5 w-3.5" }), document.createTextNode(`Înapoi (${list.length})`));
    back.addEventListener("click", (e) => {
      e.stopPropagation();
      view = "list";
      render();
    });

    const controls = document.createElement("div");
    controls.className = "flex items-center gap-0.5";

    const counter = line(
      "px-1.5 font-mono text-[11px] font-medium tabular-nums text-slate-500",
      `${idx + 1} / ${list.length}`
    );

    const prev = iconButton("Sesizarea anterioară", (e) => {
      e.stopPropagation();
      stepDetail(-1);
    });
    prev.dataset.stackAction = "prev";
    prev.append(uiIcon(ChevronLeft, { class: "h-4 w-4" }));
    prev.disabled = list.length <= 1;

    const next = iconButton("Sesizarea următoare", (e) => {
      e.stopPropagation();
      stepDetail(1);
    });
    next.dataset.stackAction = "next";
    next.append(uiIcon(ChevronRight, { class: "h-4 w-4" }));
    next.disabled = list.length <= 1;

    const closeBtn = iconButton("Închide", closePopup, "ml-0.5 h-7 w-7 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700");
    closeBtn.dataset.stackAction = "close";
    closeBtn.append(uiIcon(X, { class: "h-3.5 w-3.5" }));

    controls.append(counter, prev, next, closeBtn);
    nav.append(back, controls);

    const card = photos ? photoCard(report, "w-full", approximate, grown) : publicCard(report, "w-full");
    frag.append(nav, card);
    root.replaceChildren(frag);
  }

  popup.on("open", () => {
    onOpenChange?.(true);
    ensurePopupInView(map, popup);
  });

  popup.on("close", () => {
    onOpenChange?.(false);
    focusPin(pin);
  });

  function ensureOpen() {
    // Render before adding to the map so MapLibre measures the real card size and picks the best anchor.
    render();
    if (!mounted) {
      mounted = true;
      popup.setDOMContent(root);
    }
    if (!popup.isOpen()) {
      popup.setLngLat([spot.lng, spot.lat]).addTo(map);
    }
  }

  return {
    popup,
    openList() {
      view = "list";
      selectedId = getSelectedId();
      ensureOpen();
      focusCard(popup);
    },
    openDetail(reportId: string) {
      if (activeStatus && !spot.reports.some((r) => r.id === reportId && r.status === activeStatus)) {
        activeStatus = null;
      }
      activeReportId = reportId;
      selectedId = reportId;
      view = "detail";
      ensureOpen();
    },
    setSelectedId(id: string | null) {
      selectedId = id;
      markRows();
    },
  };
}

function rowClass(selected: boolean) {
  return (
    "group flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-700/50 " +
    (selected ? "bg-teal-50/75 hover:bg-teal-50" : "bg-white hover:bg-slate-50")
  );
}

function filterChip(
  label: string,
  count: number,
  dotColor: string | null,
  active: boolean,
  onClick: (e: MouseEvent) => void
) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.setAttribute("aria-pressed", String(active));
  btn.className =
    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700/50 " +
    (active
      ? "border-slate-900 bg-slate-900 text-white"
      : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900");

  if (dotColor) {
    const dot = document.createElement("span");
    dot.className = "h-1.5 w-1.5 rounded-full";
    dot.style.backgroundColor = dotColor;
    btn.append(dot);
  }

  btn.append(document.createTextNode(label));

  const badge = document.createElement("span");
  badge.className = active ? "font-mono text-[10px] text-white/80" : "font-mono text-[10px] text-slate-400";
  badge.textContent = String(count);
  btn.append(badge);

  btn.addEventListener("click", onClick);
  return btn;
}

function iconButton(
  label: string,
  onClick: (e: MouseEvent) => void,
  extra = "h-7 w-7 text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.className =
    "grid flex-none place-items-center rounded-lg transition-colors disabled:opacity-35 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-700/50 " +
    extra;
  btn.addEventListener("click", onClick);
  return btn;
}

// The card with the photo and the description, for staff and for the public map while
// PUBLIC_DETAILS is on. grown() runs when a description that came later made the card taller.
function photoCard(r: MapReport, widthClass: string, approximate: boolean, grown: () => void) {
  const el = document.createElement("div");
  el.className = widthClass;

  const media = document.createElement("div");
  media.className = "relative";
  const img = document.createElement("img");
  img.src = `/api/media/${r.id}`;
  img.alt = "";
  img.className = "aspect-[4/3] w-full bg-slate-100 object-cover";

  // Dark fade under the title so the white text reads on any photo.
  const shade = document.createElement("div");
  shade.className =
    "absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-slate-950/80 via-slate-950/30 to-transparent";

  const caption = document.createElement("div");
  caption.className = "absolute inset-x-3 bottom-2.5 text-white";
  const title = line(
    "flex items-center gap-1.5 text-[15px] font-semibold",
    categoryLabels[r.category as Category] ?? r.category
  );
  title.prepend(categoryIcon(r.category, { class: "h-4 w-4 flex-none text-white/80" }));
  const when = line("text-xs text-white/75", timeAgo(r.created_at));
  when.title = formatDate(r.created_at);
  caption.append(title, when);

  media.append(img, shade, statusChip(r.status), caption);
  el.append(media);

  const below = document.createElement("div");
  below.className = "space-y-3 px-3.5 py-3";
  const group = groupNote(r);
  if (group) below.append(group);
  below.hidden = !group;
  const describe = (text: string) => {
    below.prepend(line("line-clamp-3 text-sm leading-snug text-slate-600", text));
    below.hidden = false;
    grown();
  };
  withDescription(r, describe, () => describe("Descrierea nu s-a încărcat."));
  el.append(below);

  if (!approximate) {
    el.append(locationBar(r));
  }
  return el;
}

// Staff-only coordinate footer on map popups. Never rendered when approximate=true (public map).
function locationBar(r: MapReport) {
  const bar = document.createElement("div");
  bar.className =
    "flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-slate-100 bg-slate-50/70 px-3 py-2 text-[11px]";

  const coordsWrap = document.createElement("span");
  coordsWrap.className = "inline-flex items-center gap-1 font-mono text-slate-600";
  coordsWrap.title = r.exactLocation === false ? "Locație aproximativă (sesizare veche)" : "Locație exactă";
  coordsWrap.append(
    uiIcon(MapPin, { class: "h-3.5 w-3.5 flex-none text-slate-400" }),
    document.createTextNode(formatCoords(r.lat, r.lng))
  );

  const link = document.createElement("a");
  link.href = googleMapsUrl(r.lat, r.lng);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.className = "inline-flex flex-none items-center gap-1 font-semibold text-teal-700 hover:text-teal-800 hover:underline";
  link.title = "Deschide în Google Maps";
  link.addEventListener("click", (e) => e.stopPropagation());
  link.append(document.createTextNode("Google Maps"), uiIcon(ExternalLink, { class: "h-3 w-3" }));

  bar.append(coordsWrap, link);
  return bar;
}

// The public card: what, how far along, and when. No photo and no description.
function publicCard(r: MapReport, widthClass: string) {
  const el = document.createElement("div");
  el.className = `${widthClass} space-y-3 p-3.5`;

  const head = document.createElement("div");
  head.className = "flex items-center gap-3";
  const badge = document.createElement("div");
  badge.className = "grid h-10 w-10 flex-none place-items-center rounded-full";
  const color = statusColors[r.status as Status] ?? "#64748b";
  badge.style.backgroundColor = `${color}1f`;
  badge.style.color = color;
  badge.append(categoryIcon(r.category, { class: "h-5 w-5" }));
  const text = document.createElement("div");
  text.className = "min-w-0";
  text.append(
    line("text-[15px] font-semibold leading-tight text-slate-900", categoryLabels[r.category as Category] ?? r.category),
    line("mt-0.5 text-xs text-slate-500", "Locație aproximativă, cam 100 m")
  );
  head.append(badge, text);

  const chips = document.createElement("div");
  chips.className = "flex flex-wrap items-center gap-1.5";
  chips.append(statusChip(r.status, "border border-slate-200"));
  const total = reportTotalCount(r);
  if (total > 1) {
    chips.append(
      line("rounded-full bg-slate-900 px-2 py-0.5 text-xs font-medium text-white", `Raportată de ${howMany(total, "ori")}`)
    );
  }

  const when = line("border-t border-slate-100 pt-2.5 text-xs text-slate-500", timeAgo(r.created_at));
  when.title = formatDate(r.created_at);

  el.append(head, chips, when);
  return el;
}

function reportTotalCount(r: MapReport) {
  return r.members ? r.members.length + 1 : (r.count ?? 1);
}

// How many reports the pin stands for. Staff also get the photos of the ones grouped under it.
function groupNote(r: MapReport) {
  const total = reportTotalCount(r);
  if (total < 2) return null;

  const el = document.createElement("div");
  el.append(line("text-xs font-medium text-slate-500", `Raportată de ${howMany(total, "ori")}`));
  if (r.members?.length) {
    const strip = document.createElement("div");
    strip.className = "mt-1.5 flex flex-wrap gap-1.5";
    for (const id of r.members.slice(0, maxThumbs)) {
      const link = document.createElement("a");
      link.href = `/api/media/${id}`;
      link.target = "_blank";
      link.rel = "noopener";
      const img = document.createElement("img");
      img.src = `/api/media/${id}`;
      img.alt = "";
      img.className = "h-12 w-12 rounded-md bg-slate-100 object-cover";
      link.append(img);
      strip.append(link);
    }
    const more = r.members.length - maxThumbs;
    if (more > 0) strip.append(line("grid h-12 place-items-center px-1 text-xs text-slate-500", `+${more}`));
    el.append(strip);
  }
  return el;
}

function statusChip(status: string, place = "absolute left-2.5 top-2.5") {
  const el = line(
    `${place} inline-flex items-center gap-1.5 rounded-full bg-white/95 px-2 py-0.5 text-xs font-medium text-slate-800 shadow-sm`,
    statusLabels[status as Status] ?? status
  );
  const dot = document.createElement("span");
  dot.className = "h-2 w-2 rounded-full";
  dot.style.backgroundColor = statusColors[status as Status] ?? "#64748b";
  el.prepend(dot);
  return el;
}

// Opened from its pin, a card takes the focus, so the keyboard can go on in it. Opened from the list
// next to the map it doesn't: MapLibre's own focusAfterOpen scrolled a phone away from the tapped
// report, and took the letters typed in its form.
export function focusCard(popup: maplibregl.Popup) {
  popup.getElement()?.querySelector<HTMLElement>("a[href], button")?.focus({ preventScroll: true });
}

// A card that closes with the keyboard inside it leaves the focus nowhere. It goes back to the pin.
function focusPin(pin: HTMLElement) {
  if (document.activeElement === document.body) pin.focus({ preventScroll: true });
}

// Gently pans the map if any edge of the open card extends outside the map container. A card taller
// than the map (a phone, a long text) scrolls inside.
function ensurePopupInView(map: maplibregl.Map, popup: maplibregl.Popup) {
  requestAnimationFrame(() => {
    if (!popup.isOpen()) return;
    const popEl = popup.getElement();
    if (!popEl) return;
    const mapRect = map.getContainer().getBoundingClientRect();
    const pad = 16;
    const content = popEl.querySelector<HTMLElement>(".maplibregl-popup-content");
    const tip = 10;
    if (content) {
      content.style.maxHeight = `${mapRect.height - 2 * pad - tip}px`;
      content.style.overflowY = "auto";
    }
    const popRect = popEl.getBoundingClientRect();

    let dx = 0;
    let dy = 0;
    if (popRect.left < mapRect.left + pad) {
      dx = popRect.left - (mapRect.left + pad);
    } else if (popRect.right > mapRect.right - pad) {
      dx = popRect.right - (mapRect.right - pad);
    }

    if (popRect.top < mapRect.top + pad) {
      dy = popRect.top - (mapRect.top + pad);
    } else if (popRect.bottom > mapRect.bottom - pad) {
      dy = popRect.bottom - (mapRect.bottom - pad);
    }

    if (dx !== 0 || dy !== 0) {
      map.panBy([Math.round(dx), Math.round(dy)], { duration: 240 });
    }
  });
}

// Descriptions come from citizens, so they go in as text and never as HTML.
function line(className: string, text: string) {
  const el = document.createElement("div");
  el.className = className;
  el.textContent = text;
  return el;
}
