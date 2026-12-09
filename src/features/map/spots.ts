// The public and profile maps round every location to about 100 m, and staff reports can share
// exact coordinates too. Reports that land on the same point are grouped into one stacked pin at
// that point instead of being scattered in an artificial ring over neighbouring streets.

export type GeoReport = {
  id: string;
  lat: number;
  lng: number;
  status: string;
  category: string;
};

export type Spot<T extends GeoReport> = {
  key: string;
  lat: number;
  lng: number;
  reports: T[];
};

export type StatusCount = {
  status: string;
  count: number;
};

export type SpotSummary = {
  primaryStatus: string;
  secondaryStatus: string | null;
  sharedCategory: string | null;
  statusCounts: StatusCount[];
};

// Active issues stay visible on top of resolved or rejected ones when a spot mixes statuses.
export const STATUS_PRIORITY: readonly string[] = ["nou", "in_lucru", "rezolvat", "respins"];

export function spotKey(lat: number, lng: number) {
  return `${lat},${lng}`;
}

// Groups reports that sit on the exact same coordinates, keeping both spot order and report order
// identical to the incoming list (newest first).
export function groupSpots<T extends GeoReport>(reports: T[]): Spot<T>[] {
  const byKey = new Map<string, Spot<T>>();
  const spots: Spot<T>[] = [];
  for (const report of reports) {
    const key = spotKey(report.lat, report.lng);
    const existing = byKey.get(key);
    if (existing) {
      existing.reports.push(report);
    } else {
      const spot: Spot<T> = { key, lat: report.lat, lng: report.lng, reports: [report] };
      byKey.set(key, spot);
      spots.push(spot);
    }
  }
  return spots;
}

// Summarizes a spot for its stacked pin and popup header: most urgent status for the front pin,
// next distinct status (if any) for the peeking back layer, shared category if all reports match,
// and per-status counts in priority order.
export function spotSummary(reports: Pick<GeoReport, "status" | "category">[]): SpotSummary {
  const counts = new Map<string, number>();
  let sharedCategory: string | null = reports[0]?.category ?? null;

  for (const r of reports) {
    counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
    if (sharedCategory !== null && r.category !== sharedCategory) {
      sharedCategory = null;
    }
  }

  const orderedStatuses = [
    ...STATUS_PRIORITY.filter((s) => counts.has(s)),
    ...[...counts.keys()].filter((s) => !STATUS_PRIORITY.includes(s)),
  ];

  const statusCounts = orderedStatuses.map((status) => ({
    status,
    count: counts.get(status) ?? 0,
  }));

  return {
    primaryStatus: orderedStatuses[0] ?? reports[0]?.status ?? "nou",
    secondaryStatus: orderedStatuses[1] ?? null,
    sharedCategory,
    statusCounts,
  };
}

// True when every report in a zoomed-out cluster sits on the exact same point, so zooming in
// can never pull them apart into separate markers.
export function isSingleSpot(points: { lat: number; lng: number }[]): boolean {
  if (points.length === 0) return false;
  const first = spotKey(points[0].lat, points[0].lng);
  return points.every((p) => spotKey(p.lat, p.lng) === first);
}

// For compact maps without popups (the citizen profile sheet), clicking a stacked pin cycles
// through the reports sharing that point.
export function nextInSpot(ids: string[], currentId: string | null): string | null {
  if (ids.length === 0) return null;
  if (!currentId) return ids[0];
  const idx = ids.indexOf(currentId);
  if (idx === -1) return ids[0];
  return ids[(idx + 1) % ids.length];
}

// Compact counter for the stacked pin shoulder badge.
export function formatBadgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}
