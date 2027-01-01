"use client";

import { useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { Report } from "@/features/reports/queries";
import MapUnavailable from "@/features/map/MapUnavailable";
import { chisinau, createMap } from "@/features/map/setup";
import { arrangePins, clusterUntilZoom } from "@/features/map/arrange";
import type { View } from "@/features/map/view";
import { bubble, pin, stackPin } from "@/features/map/pins";
import { groupSpots, isSingleSpot, nextInSpot, spotKey, type Spot } from "@/features/map/spots";
import {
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
  // the public map: opens with this view and keeps it while pins are filtered, says the places are
  // approximate, and has its controls bottom right with a locate me button
  view?: View;
  // the pins are on the map, and it takes touches
  onPins?: () => void;
  // the streets are drawn too, see createMap
  onStreets?: () => void;
};

export default function ReportsMap({ reports, selection, onPick, photos = true, popups = true, view, onPins, onStreets }: Props) {
  const box = useRef<HTMLDivElement>(null);
  // read once, when the map is made
  const start = useRef({ view, onStreets });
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
    const { view, onStreets } = start.current;
    const m = createMap(
      {
        container: box.current!,
        center: view ? [view.lng, view.lat] : chisinau,
        zoom: view?.zoom ?? 11,
        dragRotate: false,
        pitchWithRotate: false,
      },
      onStreets
    );
    if (!m) {
      setFailed(true);
      onStreets?.();
      return;
    }
    m.touchZoomRotate.disableRotation();
    m.keyboard.disableRotation();
    const corner = view ? "bottom-right" : "top-left";
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), corner);
    if (view) m.addControl(new maplibregl.GeolocateControl({ fitBoundsOptions: { maxZoom: 15 } }), corner);
    map.current = m;
    fresh.current = true;

    return () => {
      m.remove();
      map.current = null;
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
    const isPublic = Boolean(view);

    // One marker per distinct coordinate: a normal pin when alone, or a stacked pin with a count
    // badge and interactive list/detail card when several reports share the same point.
    for (const spot of spots) {
      for (const r of spot.reports) byReport.set(r.id, spot.key);

      if (spot.reports.length === 1) {
        const r = spot.reports[0];
        const el = pin(r);
        const marker = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([spot.lng, spot.lat]);
        if (popups) marker.setPopup(createReportPopup(r, m, el, photos, isPublic));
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
              approximate: isPublic,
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
      const { single: shown, groups } = arrangePins(reports, m.getZoom(), w, h, (r) => m.project([r.lng, r.lat]));
      for (const group of groups) {
        const { el, button } = bubble(group);
        button.addEventListener("click", (e) => {
          e.stopPropagation();
          openBubble(group, m, (key) => {
            layout.current?.();
            openCard(entries.current, key);
          });
        });
        bubbles.push(
          new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat([group[0].lng, group[0].lat]).addTo(m)
        );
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

    // framing the pins would stop a flight to a picked report that is still in the new list
    const onTheWay = flyingTo.current !== null && byReport.has(flyingTo.current);
    if (reports.length > 0 && !isPublic && !onTheWay) {
      const bounds = new maplibregl.LngLatBounds();
      for (const r of reports) bounds.extend([r.lng, r.lat]);
      m.fitBounds(bounds, {
        padding: { top: 70, bottom: 30, left: 40, right: 40 },
        maxZoom: 15,
        animate: false,
      });
    }
    onPins?.();

    return () => {
      m.off("moveend", redraw);
      layout.current = null;
      for (const b of bubbles) b.remove();
      for (const entry of spotMap.values()) {
        if (entry.stack?.popup.isOpen()) entry.stack.popup.remove();
        entry.marker.remove();
      }
    };
  }, [reports, onPick, photos, popups, view, onPins]);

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
  // Escape closes the open card, wherever on the map the keyboard is
  return (
    <div
      ref={box}
      className="h-full w-full"
      onKeyDown={(e) => {
        if (e.key === "Escape") closeCards(entries.current);
      }}
    />
  );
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

// What a click on a bubble does: it zooms in until its spots come apart. If every report in it shares
// one point, it flies in and opens that spot's list straight away.
function openBubble(group: MapReport[], m: maplibregl.Map, onArriveSingleSpot: (key: string) => void) {
  if (isSingleSpot(group)) {
    const [{ lat, lng }] = group;
    flyToSpot(m, [lng, lat], 500, () => onArriveSingleSpot(spotKey(lat, lng)));
    return;
  }
  const bounds = new maplibregl.LngLatBounds();
  for (const r of group) bounds.extend([r.lng, r.lat]);
  m.fitBounds(bounds, { padding: 64, maxZoom: clusterUntilZoom + 1, duration: 500 });
}
