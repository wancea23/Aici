// Zoomed out, a city's pins pile on top of each other. Pins closer than `radius` pixels on the
// screen are grouped, and the map draws each group as one bubble with its number, bigger where
// more reports are packed together. Zooming in spreads them out again.

type ScreenPoint = { x: number; y: number };

// Groups the points that are less than `radius` px apart. Each group starts at the first point not
// yet taken and gathers the later ones within radius of that start. The screen is split into
// radius-sized squares, so each point only looks at the groups of its own square and the 8 around
// it instead of at every group. The same input order always gives the same groups, and two group
// starts are never closer than radius (the later one would have joined the first).
export function clusterPoints<P extends ScreenPoint>(points: P[], radius: number): P[][] {
  const groups: P[][] = [];
  const bySquare = new Map<string, { start: P; members: P[] }[]>();

  for (const p of points) {
    const sx = Math.floor(p.x / radius);
    const sy = Math.floor(p.y / radius);

    // the closest group start within radius, if any
    let best: { start: P; members: P[] } | null = null;
    let bestDistance = radius;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const group of bySquare.get(`${sx + dx},${sy + dy}`) ?? []) {
          const d = Math.hypot(group.start.x - p.x, group.start.y - p.y);
          if (d < bestDistance) {
            best = group;
            bestDistance = d;
          }
        }
      }
    }

    if (best) {
      best.members.push(p);
    } else {
      const group = { start: p, members: [p] };
      const key = `${sx},${sy}`;
      bySquare.set(key, [...(bySquare.get(key) ?? []), group]);
      groups.push(group.members);
    }
  }
  return groups;
}

// The bubble's width in px: bigger where more reports are packed together.
export function bubbleSize(count: number) {
  if (count < 10) return 36;
  if (count < 50) return 44;
  if (count < 200) return 52;
  return 60;
}
