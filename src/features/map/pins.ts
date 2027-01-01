import { createElement, Layers } from "lucide";
import type { MapReport } from "@/features/map/ReportsMap";
import { bubbleSize } from "@/features/map/cluster";
import { formatBadgeCount, spotKey, spotSummary, type Spot } from "@/features/map/spots";
import {
  categoryIcons,
  categoryLabels,
  statusColors,
  statusLabels,
  type Category,
  type Status,
} from "@/features/reports/validation";
import { howMany } from "@/ui/format";

// How pins and bubbles look. Without MapLibre, because the picture shown before the map draws the
// same ones (MapPreview.tsx). data-spot says which spot a pin stands for, and the first one of a bubble.

const svgNS = "http://www.w3.org/2000/svg";
export const pinShape = "M16 38C12 33 3 24 3 15a13 13 0 1 1 26 0c0 9-9 18-13 23z";

export function categoryIcon(category: string, attrs: Record<string, string | number>) {
  return createElement(categoryIcons[category as Category] ?? categoryIcons.altul, attrs);
}

// One bubble for pins that would cover each other at this zoom, with how many there are. It sits
// on the group's first pin, since group starts are always clusterPx apart (the middle of each group
// could put two bubbles on top of each other).
export function bubble(group: MapReport[]) {
  const count = group.length;
  const label = `${howMany(count, "sesizări")} aici. Apasă ca să mărești harta.`;

  const el = document.createElement("div");
  el.className = "report-cluster";
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.spot = spotKey(group[0].lat, group[0].lng);
  button.title = label;
  button.setAttribute("aria-label", label);
  button.textContent = count > 999 ? "999+" : String(count);
  const size = `${bubbleSize(count)}px`;
  button.style.width = size;
  button.style.height = size;
  el.append(button);
  return { el, button };
}

export function pin(r: MapReport) {
  const el = document.createElement("div");
  el.className = "report-pin";
  el.dataset.spot = spotKey(r.lat, r.lng);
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
export function stackPin(spot: Spot<MapReport>) {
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
  button.dataset.spot = spot.key;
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
