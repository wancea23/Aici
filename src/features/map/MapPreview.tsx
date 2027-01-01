"use client";

import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import type { MapReport } from "@/features/map/ReportsMap";
import { arrangePins } from "@/features/map/arrange";
import { bubble, pin, stackPin } from "@/features/map/pins";
import { groupSpots } from "@/features/map/spots";
import { fitInCss, placePicture, toScreen, type Picture, type Place, type Size, type View } from "@/features/map/view";
import tall from "@/features/map/pictures/chisinau-tall.webp";
import wide from "@/features/map/pictures/chisinau-wide.webp";

// The streets of Chisinau, the same style as the map (setup.ts). One for phones and one for wider
// screens, docs/PERFORMANCE.md says how to make them again.
const middle = { lng: 28.85, lat: 47.02 };
export const wideScreen = "(min-width: 768px)";
export const pictures: Record<"tall" | "wide", Picture> = {
  tall: { ...middle, zoom: 11, width: 1108, height: 1398, src: tall.src },
  wide: { ...middle, zoom: 11.5, width: 2966, height: 1648, src: wide.src },
};

type Props = {
  reports: MapReport[];
  // what the map opens on, for the picture before any script runs
  places: Place[];
  // null until the page is measured in the browser, then the pins come too
  shown: { view: View; size: Size; place: ReturnType<typeof placePicture> } | null;
  // what is going on with the map, if anything
  note: string;
  // the map is there under the picture, and touches go to it
  passThrough: boolean;
  onTap: (spot: string) => void;
};

// What the public map looks like until someone touches it: a picture with the real pins on it. The
// map library keeps a slow phone busy for seconds, and many people only look.
export default function MapPreview({ reports, places, shown, note, passThrough, onTap }: Props) {
  const pins = useRef<HTMLDivElement>(null);
  const start = useMemo(() => fitInCss(places, pictures.tall, pictures.wide) as CSSProperties, [places]);

  useEffect(() => {
    if (!shown) return;
    const { view, size } = shown;
    const at = (r: MapReport) => toScreen(r, view, size);
    const { single, groups } = arrangePins(reports, view.zoom, size.width, size.height, at);

    const put = (el: HTMLElement, r: MapReport, anchor: string) => {
      const { x, y } = at(r);
      const holder = document.createElement("div");
      holder.className = `absolute -translate-x-1/2 ${anchor}`;
      holder.style.left = `${x}px`;
      holder.style.top = `${y}px`;
      holder.append(el);
      return holder;
    };
    const bubbles = groups.map((group) => put(bubble(group).el, group[0], "-translate-y-1/2"));
    const spots = groupSpots(reports)
      .filter((spot) => single.has(spot.key))
      .map((spot) => {
        if (spot.reports.length > 1) return put(stackPin(spot).el, spot.reports[0], "-translate-y-full");
        const el = pin(spot.reports[0]);
        el.tabIndex = 0;
        el.setAttribute("role", "button");
        return put(el, spot.reports[0], "-translate-y-full");
      });
    pins.current!.replaceChildren(...bubbles, ...spots);
  }, [reports, shown]);

  const tap = (target: EventTarget) => {
    const spot = (target as Element).closest<HTMLElement>("[data-spot]")?.dataset.spot;
    if (spot) onTap(spot);
  };

  return (
    // above the map and its pins, below its buttons (z-index 2)
    <div
      data-map-preview
      className={`absolute inset-0 z-[1] overflow-hidden bg-[#f8f4f0] [container-type:size] ${passThrough ? "pointer-events-none" : ""}`}
      onClick={(e) => tap(e.target)}
      onKeyDown={(e) => {
        // the pins that are real buttons turn these into a click by themselves
        if ((e.key !== "Enter" && e.key !== " ") || (e.target as Element).tagName === "BUTTON") return;
        e.preventDefault();
        tap(e.target);
      }}
    >
      <picture>
        <source media={wideScreen} srcSet={pictures.wide.src} />
        <img
          src={pictures.tall.src}
          alt=""
          fetchPriority="high"
          draggable={false}
          className="map-picture"
          // measured: the exact numbers, or nothing if the picture does not fit this screen
          style={shown ? (shown.place ? { ...shown.place, visibility: "visible" } : { display: "none" }) : start}
        />
      </picture>
      <div ref={pins} />
      <p className="absolute bottom-0 left-0 rounded-tr bg-white/80 px-1.5 py-0.5 text-[11px] text-slate-700">
        ©{" "}
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener" className="hover:underline">
          OpenStreetMap
        </a>
        , OpenMapTiles, OpenFreeMap
      </p>
      <div role="status" className="absolute inset-x-0 top-4 flex justify-center">
        {note && (
          <span className="map-starting rounded-full bg-surface-container-lowest px-4 py-2 font-label-lg text-label-lg text-on-surface-variant shadow">
            {note}
          </span>
        )}
      </div>
    </div>
  );
}
