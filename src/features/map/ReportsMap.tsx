"use client";

import { useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { createElement, Layers } from "lucide";
import type { Report } from "@/features/reports/queries";
import {
  categoryLabels,
  statusColors,
  statusLabels,
  type Category,
  type Status,
} from "@/features/reports/validation";
import { howMany } from "@/ui/format";
import MapUnavailable from "@/features/map/MapUnavailable";
import { chisinau, createMap, pinShape } from "@/features/map/setup";
import { bubbleSize, clusterPoints } from "@/features/map/cluster";
import {
  formatBadgeCount,
  groupSpots,
  isSingleSpot,
  nextInSpot,
  spotKey,
  spotSummary,
  type Spot,
} from "@/features/map/spots";
import {
  categoryIcon,
  createReportPopup,
  createStackPopup,
  focusCard,
  type StackPopupController,
} from "@/features/map/popups";

export type Selection = { id: string; from: "map" | "list" } | null;

// What a pin needs. Staff pass whole reports, the public map only these fields.
export type MapReport = Pick<Report, "id" | "category" | "status" | "lat" | "lng" | "created_at"> & {
  description?: string;
  // a group is one pin: staff get the ids grouped under it, the public map only the count
  members?: string[];
  count?: number;
  // staff only: true when lat/lng came from the encrypted exact location, false for older rows
  exactLocation?: boolean;
};

type SpotEntry = {
  spot: Spot<MapReport>;
  marker: maplibregl.Marker;
  stack: StackPopupController | null;
};

type Props = {
  reports: MapReport[];
  selection: Selection;
  onPick: (id: string) => void;
  // off on the public map, photos are for staff only
  photos?: boolean;
  // off where the map is too small for a popup, like the profile's report sheet
  popups?: boolean;
  // the public map: frame only the reports inside this box (west, south, east, north), once,
  // so filtering pins does not move the view; controls bottom right with a locate me button
  area?: [number, number, number, number];
};

const svgNS = "http://www.w3.org/2000/svg";
// Zoomed out, pins closer than this on screen become one bubble with their number (see cluster.ts).
// The biggest bubble is 60 px wide, so bubbles this far apart never cover each other.
const clusterPx = 60;
// From this zoom on every spot shows on its own. Picking a report in the list flies to 15 too.
const clusterUntilZoom = 15;

export default function ReportsMap({ reports, selection, onPick, photos = true, popups = true, area }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const framed = useRef(false);
  // the controls are placed once, when the map is made
  const publicTools = useRef(Boolean(area));
  const map = useRef<maplibregl.Map | null>(null);
  const entries = useRef(new Map<string, SpotEntry>());
  const reportSpot = useRef(new Map<string, string>());
  const selectionId = useRef<string | null>(null);
  // redraws pins and bubbles for the current zoom, set by the effect that makes the pins
  const layout = useRef<(() => void) | null>(null);
  // true until the map has been given its first view
  const fresh = useRef(true);
  // the report picked in the list, while the map is still flying to it
  const flyingTo = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const m = createMap({
      container: box.current!,
      center: chisinau,
      zoom: 11,
      dragRotate: false,
      pitchWithRotate: false,
    });
    if (!m) {
      setFailed(true);
      return;
    }
    m.touchZoomRotate.disableRotation();
    m.keyboard.disableRotation();
    const corner = publicTools.current ? "bottom-right" : "top-left";
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), corner);
    if (publicTools.current) m.addControl(new maplibregl.GeolocateControl({ fitBoundsOptions: { maxZoom: 15 } }), corner);
    // Escape closes the open card, wherever on the map the keyboard is
    m.getContainer().addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeCards(entries.current);
    });
    map.current = m;
    fresh.current = true;

    return () => {
      m.remove();
      map.current = null;
      framed.current = false;
    };
  }, []);

  useEffect(() => {
    const m = map.current;
    if (!m) return;

    const spotMap = new Map<string, SpotEntry>();
    const byReport = new Map<string, string>();
    entries.current = spotMap;
    reportSpot.current = byReport;

    const spots = groupSpots(reports);
    const approximate = Boolean(area);

    // One marker per distinct coordinate: a normal pin when alone, or a stacked pin with a count
    // badge and interactive list/detail card when several reports share the same point.
    for (const spot of spots) {
      for (const r of spot.reports) byReport.set(r.id, spot.key);

      if (spot.reports.length === 1) {
        const r = spot.reports[0];
        const el = pin(r);
        const marker = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([spot.lng, spot.lat]);
        if (popups) marker.setPopup(createReportPopup(r, m, el, photos, approximate));
        const pick = () => {
          closeCards(spotMap, spot.key);
          onPick(r.id);
        };
        el.addEventListener("click", pick);
        // MapLibre has its own Enter and Space for this, but forgets it when the pin goes on the map
        el.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          pick();
          marker.togglePopup();
          const popup = marker.getPopup();
          if (popup) focusCard(popup);
        });
        spotMap.set(spot.key, { spot, marker, stack: null });
      } else {
        const { el, button } = stackPin(spot);
        const marker = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([spot.lng, spot.lat]);
        const stack = popups
          ? createStackPopup({
              spot,
              map: m,
              pin: button,
              photos,
              approximate,
              onPick,
              getSelectedId: () => selectionId.current,
              onOpenChange: (open) => el.classList.toggle("is-open", open),
            })
          : null;

        button.addEventListener("click", (e) => {
          e.stopPropagation();
          if (stack) {
            if (stack.popup.isOpen()) {
              stack.popup.remove();
            } else {
              closeCards(spotMap, spot.key);
              stack.openList();
            }
          } else {
            const nextId = nextInSpot(
              spot.reports.map((r) => r.id),
              selectionId.current
            );
            if (nextId) onPick(nextId);
          }
        });

        spotMap.set(spot.key, { spot, marker, stack });
      }
    }

    const onMap = new Set<string>();
    let bubbles: maplibregl.Marker[] = [];

    // After every move or zoom: pins that would cover each other on screen become one bubble, and
    // only what is on screen (with half a screen around it, so a short drag finds them there
    // already) is drawn at all. Everything else stays off the page until the map gets to it.
    const redraw = () => {
      const focusInside = m.getContainer().contains(document.activeElement);
      for (const b of bubbles) b.remove();
      bubbles = [];
      const { clientWidth: w, clientHeight: h } = m.getContainer();
      const margin = Math.max(w, h) / 2;
      const shown = new Set<string>();

      if (m.getZoom() >= clusterUntilZoom) {
        for (const spot of spots) {
          const p = m.project([spot.lng, spot.lat]);
          if (p.x > -margin && p.y > -margin && p.x < w + margin && p.y < h + margin) {
            shown.add(spot.key);
          }
        }
      } else {
        const points = reports
          .map((r) => ({ r, ...m.project([r.lng, r.lat]) }))
          .filter((p) => p.x > -margin && p.y > -margin && p.x < w + margin && p.y < h + margin);
        for (const group of clusterPoints(points, clusterPx)) {
          if (group.length === 1) {
            shown.add(spotKey(group[0].r.lat, group[0].r.lng));
          } else {
            bubbles.push(
              bubble(
                group.map((p) => p.r),
                m,
                (key) => {
                  layout.current?.();
                  openCard(entries.current, key);
                }
              ).addTo(m)
            );
          }
        }
      }

      for (const [key, entry] of spotMap) {
        if (shown.has(key) && !onMap.has(key)) {
          entry.marker.addTo(m);
          onMap.add(key);
        } else if (!shown.has(key) && onMap.has(key)) {
          if (entry.stack?.popup.isOpen()) entry.stack.popup.remove();
          entry.marker.remove();
          onMap.delete(key);
        }
      }
      // the bubble or pin the keyboard was on is gone: go on from the map, its pins come right after
      if (focusInside && document.activeElement === document.body) m.getCanvas().focus({ preventScroll: true });
    };
    layout.current = redraw;
    redraw();
    m.on("moveend", redraw);

    const inside = area
      ? reports.filter((r) => r.lng >= area[0] && r.lat >= area[1] && r.lng <= area[2] && r.lat <= area[3])
      : reports;
    // framing the pins would stop a flight to a picked report that is still in the new list
    const onTheWay = flyingTo.current !== null && byReport.has(flyingTo.current);
    if (inside.length > 0 && !(area && framed.current) && !onTheWay) {
      framed.current = true;
      const bounds = new maplibregl.LngLatBounds();
      for (const r of inside) bounds.extend([r.lng, r.lat]);
      m.fitBounds(bounds, {
        padding: { top: 70, bottom: 30, left: 40, right: 40 },
        maxZoom: 15,
        animate: false,
      });
    }

    return () => {
      m.off("moveend", redraw);
      layout.current = null;
      for (const b of bubbles) b.remove();
      for (const entry of spotMap.values()) {
        if (entry.stack?.popup.isOpen()) entry.stack.popup.remove();
        entry.marker.remove();
      }
    };
  }, [reports, onPick, photos, popups, area]);

  // The picked report (or the stacked pin holding it) stays raised on the map.
  useEffect(() => {
    selectionId.current = selection?.id ?? null;
    const selectedKey = selection?.id ? reportSpot.current.get(selection.id) : null;
    for (const [key, entry] of entries.current) {
      entry.marker.getElement().classList.toggle("is-selected", key === selectedKey);
      entry.stack?.setSelectedId(selection?.id ?? null);
    }
  }, [selection, reports]);

  // A report picked in the list: fly to its pin and open its card. On the profile one is picked
  // from the start, and then the map opens right there, without loading a view it only leaves.
  useEffect(() => {
    const duration = fresh.current ? 0 : 600;
    fresh.current = false;
    if (selection?.from !== "list") return;
    const m = map.current;
    const { id } = selection;
    const key = reportSpot.current.get(id);
    const entry = key ? entries.current.get(key) : null;
    if (!m || !entry) return;

    closeCards(entries.current, key);
    // If we are already looking right at this stack with its card open, switch straight to the report.
    if (entry.stack?.popup.isOpen() && m.getZoom() >= clusterUntilZoom) {
      entry.stack.openDetail(id);
      return;
    }

    const land = () => {
      flyingTo.current = null;
      // the pin may have been inside a bubble until now
      layout.current?.();
      openCard(entries.current, reportSpot.current.get(id), id);
    };
    flyingTo.current = id;
    flyToSpot(m, entry.marker.getLngLat(), duration, land);

    return () => {
      flyingTo.current = null;
      m.off("moveend", land);
    };
  }, [selection]);

  if (failed) return <MapUnavailable />;
  return <div ref={box} className="h-full w-full" />;
}

// Closes every open card except one, so at most one is open at a time.
function closeCards(entries: Map<string, SpotEntry>, exceptKey?: string) {
  for (const [key, { marker, stack }] of entries) {
    if (key === exceptKey) continue;
    for (const popup of [stack?.popup, marker.getPopup()]) if (popup?.isOpen()) popup.remove();
  }
}

// Opens a spot's card when a flight to it ends. The list can change during the flight, which takes
// the old pins off the map, and a flight that was cut short can end where the pin isn't drawn. So
// the pin is looked up now, and without one on the map nothing opens.
function openCard(entries: Map<string, SpotEntry>, key: string | undefined, id?: string) {
  const entry = key ? entries.get(key) : null;
  if (!entry?.marker.getElement().isConnected) return;
  closeCards(entries, key);
  if (entry.stack && id) entry.stack.openDetail(id);
  else if (entry.stack) entry.stack.openList();
  else if (!entry.marker.getPopup()?.isOpen()) entry.marker.togglePopup();
}

// Flies to a spot, close enough for it to show on its own, then calls onArrive. It listens before
// the flight starts, because with "reduce motion" on the map is there at once. stop() comes first,
// since the end of an earlier flight is a "moveend" too.
function flyToSpot(m: maplibregl.Map, center: maplibregl.LngLatLike, duration: number, onArrive: () => void) {
  m.stop();
  m.once("moveend", onArrive);
  m.flyTo({ center, zoom: Math.max(m.getZoom(), clusterUntilZoom), duration });
}

// One bubble for pins that would cover each other at this zoom, with how many there are. It sits
// on the group's first pin, since group starts are always clusterPx apart (the middle of each group
// could put two bubbles on top of each other). A click zooms in until spots come apart; if every
// report in the bubble shares one point, it flies in and opens that spot's list straight away.
function bubble(group: MapReport[], m: maplibregl.Map, onArriveSingleSpot: (key: string) => void) {
  const count = group.length;
  const label = `${howMany(count, "sesizări")} aici. Apasă ca să mărești harta.`;

  const el = document.createElement("div");
  el.className = "report-cluster";
  const button = document.createElement("button");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.textContent = count > 999 ? "999+" : String(count);
  const size = `${bubbleSize(count)}px`;
  button.style.width = size;
  button.style.height = size;
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    if (isSingleSpot(group)) {
      const [{ lat, lng }] = group;
      flyToSpot(m, [lng, lat], 500, () => onArriveSingleSpot(spotKey(lat, lng)));
      return;
    }
    const bounds = new maplibregl.LngLatBounds();
    for (const r of group) bounds.extend([r.lng, r.lat]);
    m.fitBounds(bounds, { padding: 64, maxZoom: clusterUntilZoom + 1, duration: 500 });
  });
  el.append(button);
  return new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([group[0].lng, group[0].lat]);
}

function pin(r: MapReport) {
  const el = document.createElement("div");
  el.className = "report-pin";
  el.title = `${categoryLabels[r.category as Category] ?? r.category}, ${statusLabels[r.status as Status] ?? r.status}`;
  el.style.setProperty("--pin", statusColors[r.status as Status] ?? "#64748b");

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 32 40");
  svg.setAttribute("width", "32");
  svg.setAttribute("height", "40");

  const shape = document.createElementNS(svgNS, "path");
  shape.setAttribute("class", "report-pin-shape");
  shape.setAttribute("d", pinShape);

  svg.append(shape, categoryIcon(r.category, { x: 8, y: 7, width: 16, height: 16, "stroke-width": 2.5 }));
  el.append(svg);
  return el;
}

// Stacked pin for reports sharing the exact same point: a tilted back teardrop anchored at the
// same tip shows depth (tinted with the secondary status when mixed), and a dark counter badge on
// the upper-right shoulder shows how many reports sit here.
function stackPin(spot: Spot<MapReport>) {
  const summary = spotSummary(spot.reports);
  const count = spot.reports.length;
  const breakdown = summary.statusCounts
    .map(({ status, count: n }) => `${n} ${statusLabels[status as Status] ?? status}`)
    .join(", ");
  const label = `${howMany(count, "sesizări")} aici (${breakdown}). Apasă ca să le vezi.`;

  const el = document.createElement("div");
  el.className = "report-stack";

  const button = document.createElement("button");
  button.type = "button";
  button.className = "report-stack-btn";
  button.title = label;
  button.setAttribute("aria-label", label);
  const primaryColor = statusColors[summary.primaryStatus as Status] ?? "#64748b";
  const backColor = summary.secondaryStatus
    ? (statusColors[summary.secondaryStatus as Status] ?? primaryColor)
    : primaryColor;
  button.style.setProperty("--pin", primaryColor);
  button.style.setProperty("--pin-back", backColor);
  if (!summary.secondaryStatus) button.dataset.uniform = "true";

  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 44 44");
  svg.setAttribute("width", "44");
  svg.setAttribute("height", "44");
  svg.setAttribute("aria-hidden", "true");

  const backGroup = document.createElementNS(svgNS, "g");
  backGroup.setAttribute("class", "report-stack-back");
  const backShape = document.createElementNS(svgNS, "path");
  backShape.setAttribute("class", "report-stack-back-shape");
  backShape.setAttribute("d", pinShape);
  backShape.setAttribute("transform", "translate(6 5)");
  backGroup.append(backShape);

  const frontGroup = document.createElementNS(svgNS, "g");
  frontGroup.setAttribute("transform", "translate(6 5)");
  const frontShape = document.createElementNS(svgNS, "path");
  frontShape.setAttribute("class", "report-pin-shape");
  frontShape.setAttribute("d", pinShape);

  const glyph = summary.sharedCategory
    ? categoryIcon(summary.sharedCategory, { x: 8, y: 7, width: 16, height: 16, "stroke-width": 2.4 })
    : createElement(Layers, { x: 8, y: 7, width: 16, height: 16, "stroke-width": 2.3 });

  frontGroup.append(frontShape, glyph);
  svg.append(backGroup, frontGroup);

  const badge = document.createElement("span");
  badge.className = "report-stack-badge";
  badge.setAttribute("aria-hidden", "true");
  badge.textContent = formatBadgeCount(count);

  button.append(svg, badge);
  el.append(button);
  return { el, button };
}
