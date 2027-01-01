"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MapPinPlus } from "lucide";
import Icon from "@/ui/Icon";
import { loadDescriptions } from "@/features/map/descriptions";
import MapPreview, { pictures, wideScreen } from "@/features/map/MapPreview";
import type { MapReport, Selection } from "@/features/map/ReportsMap";
import { fitView, placePicture, type Size } from "@/features/map/view";
import {
  categories,
  categoryLabels,
  statusColors,
  statusLabels,
  statuses,
  type Status,
} from "@/features/reports/labels";

// The map needs the browser and is big, so its code is not in the page. Loaded by hand and not with
// next/dynamic: there, a lost connection puts the error page in place of the whole page.
const loadMap = () => import("@/features/map/ReportsMap").then((m) => m.default);
type ReportsMap = Awaited<ReturnType<typeof loadMap>>;

// Rejected reports are not on the public map, so they get no chip either.
const shown = statuses.filter((s) => s !== "respins");

// The map opens on the pins in Chisinau, not on every pin in the country, and on the city itself when
// it has none.
const inChisinau = (r: MapReport) => r.lng >= 28.65 && r.lng <= 29.05 && r.lat >= 46.9 && r.lat <= 47.12;
const wholeCity = [
  { lng: 28.75, lat: 46.95 },
  { lng: 28.95, lat: 47.08 },
];

// picture: only the picture with the pins. starting: someone touched the page, the map is loading.
// pins: the map is under the picture and takes the touches. map: its streets are drawn, no picture.
type Stage = "picture" | "starting" | "pins" | "map";
// Anything a person does on the page starts the map. The last two are for screen readers, which can
// move and click without a mouse or a key.
const signs = ["pointerdown", "pointermove", "touchstart", "wheel", "keydown", "focusin", "click"];

// details: photos and descriptions in the popups, on while PUBLIC_DETAILS is set
export default function PublicMap({ reports, details }: { reports: MapReport[]; details: boolean }) {
  const [selection, setSelection] = useState<Selection>(null);
  const pick = useCallback((id: string) => setSelection({ id, from: "map" }), []);
  const [hidden, setHidden] = useState<Status[]>([]);
  const [category, setCategory] = useState("");

  const frame = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Stage>("picture");
  // the map's code, once it is here
  const [ReportsMap, setReportsMap] = useState<ReportsMap | null>(null);
  const [lost, setLost] = useState(false);
  const [size, setSize] = useState<(Size & { wide: boolean }) | null>(null);
  // true once the map has its pins
  const ready = useRef(false);
  // the pin tapped on the picture, opened as soon as the map is there
  const tapped = useRef<string | null>(null);

  useEffect(() => {
    if (stage !== "picture") return;
    // a map started without internet would never get its streets, so the picture waits for the next touch
    const start = () => (navigator.onLine ? setStage("starting") : setLost(true));
    // already touched: before the scripts ran, or on the page that led here
    if (navigator.userActivation?.hasBeenActive) start();
    for (const sign of signs) window.addEventListener(sign, start, { passive: true });
    return () => {
      for (const sign of signs) window.removeEventListener(sign, start);
    };
  }, [stage]);

  // The picture follows the size of the page until the map starts from it.
  const settled = stage !== "picture" && size !== null;
  useEffect(() => {
    if (settled) return;
    const measure = new ResizeObserver(([{ contentRect: box }]) =>
      setSize({ width: box.width, height: box.height, wide: window.matchMedia(wideScreen).matches })
    );
    measure.observe(frame.current!);
    return () => measure.disconnect();
  }, [settled]);

  // All the reports of the city, so a filter does not move the map.
  const city = useMemo(() => {
    const inside = reports.filter(inChisinau);
    return inside.length > 0 ? inside : wholeCity;
  }, [reports]);
  const first = useMemo(() => {
    if (!size) return null;
    const view = fitView(city, size);
    return { view, size, place: placePicture(size.wide ? pictures.wide : pictures.tall, view, size) };
  }, [city, size]);

  // Without a picture that fits, the map starts by itself.
  const started = stage !== "picture" || (first !== null && !first.place);

  // Without a connection the picture stays and the next touch tries again.
  useEffect(() => {
    if (!started || ReportsMap) return;
    if (details) loadDescriptions().catch(() => {});
    loadMap().then(
      (map) => setReportsMap(() => map),
      () => {
        setLost(true);
        setStage("picture");
      }
    );
  }, [started, stage, ReportsMap, details]);

  // When the page is done and the phone has nothing to do, the map's code comes quietly, so the first
  // touch doesn't wait for the download. Not on 2G, and not for people who save data.
  useEffect(() => {
    const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
    if (connection?.saveData || connection?.effectiveType?.includes("2g")) return;
    const load = () => loadMap().then((map) => setReportsMap(() => map), () => {});
    // Safari has no requestIdleCallback
    const whenIdle = () => ("requestIdleCallback" in window ? requestIdleCallback(load) : setTimeout(load, 1000));
    if (document.readyState === "complete") whenIdle();
    else window.addEventListener("load", whenIdle, { once: true });
    return () => window.removeEventListener("load", whenIdle);
  }, []);

  let note = stage === "starting" ? "Se pornește harta…" : "";
  if (lost && stage === "picture") note = "Harta nu s-a încărcat. Verifică internetul și încearcă din nou.";

  const streetsDrawn = useCallback(() => setStage("map"), []);
  const findPin = (spot?: string | null) =>
    spot ? frame.current?.querySelector<HTMLElement>(`.maplibregl-map [data-spot="${spot}"]`) : null;
  const openTapped = useCallback(() => {
    if (!ready.current) return;
    findPin(tapped.current)?.click();
    tapped.current = null;
  }, []);
  const pinsDrawn = useCallback(() => {
    ready.current = true;
    setStage((s) => (s === "map" ? s : "pins"));
    // the keyboard goes on from the same pin
    const focused = document.activeElement?.closest<HTMLElement>("[data-map-preview] [data-spot]");
    findPin(focused?.dataset.spot)?.focus({ preventScroll: true });
    openTapped();
  }, [openTapped]);
  // The map can be ready between the finger going down, which starts it, and the click.
  const tap = useCallback(
    (spot: string) => {
      tapped.current = spot;
      openTapped();
    },
    [openTapped]
  );
  // And it can take over in the middle of a press: down on a pin of the picture, up on the same pin of
  // the map. The browser gives such a click to neither of them.
  useEffect(() => {
    const spotAt = (el: Element | null) => el?.closest<HTMLElement>("[data-spot]")?.dataset.spot;
    let pressed: string | undefined;
    const down = (e: PointerEvent) => {
      const el = e.target as Element;
      pressed = el.closest("[data-map-preview]") ? spotAt(el) : undefined;
    };
    const click = (e: MouseEvent) => {
      const missed = pressed && !spotAt(e.target as Element);
      if (missed && spotAt(document.elementFromPoint(e.clientX, e.clientY)) === pressed) tap(pressed!);
      pressed = undefined;
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("click", click);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("click", click);
    };
  }, [tap]);

  const counts: Record<string, number> = {};
  for (const r of reports) counts[r.status] = (counts[r.status] ?? 0) + 1;

  const visible = useMemo(
    () => reports.filter((r) => !hidden.includes(r.status as Status) && (!category || r.category === category)),
    [reports, hidden, category]
  );

  const toggle = (s: Status) => setHidden((h) => (h.includes(s) ? h.filter((x) => x !== s) : [...h, s]));

  return (
    <div className="flex flex-1 flex-col">
      <div className="border-b border-outline-variant/60 bg-surface-container-low">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div role="group" aria-label="Arată pe hartă" className="flex flex-wrap gap-2">
            {shown.map((s) => {
              const on = !hidden.includes(s);
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggle(s)}
                  className={`flex h-9 items-center gap-2 rounded-full border px-3 font-label-lg text-label-lg transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                    on
                      ? "border-outline-variant bg-surface-container-lowest text-on-surface shadow-sm"
                      : "border-dashed border-outline-variant text-on-surface-variant opacity-60"
                  }`}
                >
                  <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: statusColors[s] }} />
                  {statusLabels[s]}
                  <span className="rounded-full bg-surface-container px-1.5 font-mono text-[11px]">{counts[s] ?? 0}</span>
                </button>
              );
            })}
          </div>

          <div className="flex w-full items-center gap-2 sm:w-auto">
            <label className="flex-1 sm:flex-none">
              <span className="sr-only">Categorie</span>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="h-10 w-full rounded-full border border-outline-variant bg-surface-container-lowest px-4 font-label-lg text-label-lg text-on-surface focus:outline-none focus:ring-2 focus:ring-primary sm:w-56"
              >
                <option value="">Toate categoriile ({reports.length})</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {categoryLabels[c]}
                  </option>
                ))}
              </select>
            </label>
            <Link
              href="/"
              className="flex h-10 shrink-0 items-center gap-2 rounded-full bg-primary px-4 font-label-lg text-label-lg text-on-primary shadow-sm transition-colors hover:bg-primary-container"
            >
              <Icon node={MapPinPlus} className="h-[18px] w-[18px]" />
              <span className="hidden sm:inline">Raportează o problemă</span>
              <span className="sm:hidden">Raportează</span>
            </Link>
          </div>
        </div>
      </div>

      <div
        ref={frame}
        className="relative isolate h-[calc(100vh-13rem)] min-h-[24rem] w-full bg-surface-container-low"
      >
        {first && started && ReportsMap && (
          // a card would open under the picture
          <div className="h-full" onClickCapture={streetsDrawn} onKeyDownCapture={streetsDrawn}>
            <ReportsMap
              reports={visible}
              selection={selection}
              onPick={pick}
              photos={details}
              view={first.view}
              onPins={pinsDrawn}
              onStreets={streetsDrawn}
            />
          </div>
        )}
        {stage !== "map" && (
          <MapPreview
            reports={visible}
            places={city}
            shown={first}
            note={note}
            passThrough={stage === "pins"}
            onTap={tap}
          />
        )}
        {visible.length === 0 && (
          <p className="pointer-events-none absolute left-1/2 top-4 z-10 -translate-x-1/2 rounded-full bg-surface-container-lowest px-4 py-2 font-label-lg text-label-lg text-on-surface-variant shadow">
            {reports.length === 0 ? "Nicio sesizare încă" : "Nicio sesizare pentru filtrele alese"}
          </p>
        )}
      </div>
    </div>
  );
}
