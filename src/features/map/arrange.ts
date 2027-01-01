import { clusterPoints } from "@/features/map/cluster";
import { spotKey } from "@/features/map/spots";

// Zoomed out, pins closer than this on screen become one bubble with their number (see cluster.ts).
// The biggest bubble is 60 px wide, so bubbles this far apart never cover each other.
const clusterPx = 60;
// From this zoom on every spot shows on its own. Picking a report in the list flies to 15 too.
export const clusterUntilZoom = 15;

type Place = { lat: number; lng: number };

// What to draw for one view: which spots show as their own pin (by key), and which reports share a
// bubble. Only what is on screen counts, with half a screen around it, so a short drag finds those
// pins there already. toScreen gives a report's place in px from the top left corner.
export function arrangePins<R extends Place>(
  reports: R[],
  zoom: number,
  width: number,
  height: number,
  toScreen: (r: R) => { x: number; y: number }
) {
  const margin = Math.max(width, height) / 2;
  const points = reports
    .map((r) => {
      const { x, y } = toScreen(r);
      return { r, x, y };
    })
    .filter((p) => p.x > -margin && p.y > -margin && p.x < width + margin && p.y < height + margin);

  const single = new Set<string>();
  const groups: R[][] = [];
  if (zoom >= clusterUntilZoom) {
    for (const { r } of points) single.add(spotKey(r.lat, r.lng));
    return { single, groups };
  }
  for (const group of clusterPoints(points, clusterPx)) {
    if (group.length === 1) single.add(spotKey(group[0].r.lat, group[0].r.lng));
    else groups.push(group.map((p) => p.r));
  }
  return { single, groups };
}
