export type Box = { left: number; top: number; width: number; height: number };
export type ScoredBox = Box & { score: number };

// Images at or below this longest side already fit cleanly inside a 640x640 detector at near
// native pixel resolution, so cropping sub-tiles would only upscale them without adding detail.
const TILE_THRESHOLD = 720;

// Detection models shrink the input to a fixed square (640x640 for the plate detector), so a
// distant license plate in a 1600px phone photo can shrink below the model's sweet spot. Running
// the full image plus a 2x2 grid of 58% overlapping crops (16% overlap across the center seams)
// catches both large close-up plates and distant plates down to ~33px wide in half the passes
// of a 3x3 grid.
export function buildTiles(width: number, height: number): Box[] {
  const full: Box = { left: 0, top: 0, width, height };
  if (Math.max(width, height) <= TILE_THRESHOLD) return [full];

  const tiles: Box[] = [full];
  const fraction = 0.58;
  const tileWidth = Math.max(1, Math.round(width * fraction));
  const tileHeight = Math.max(1, Math.round(height * fraction));
  const xs = [0, Math.max(0, width - tileWidth)];
  const ys = [0, Math.max(0, height - tileHeight)];
  for (const top of ys) {
    for (const left of xs) {
      tiles.push({ left, top, width: tileWidth, height: tileHeight });
    }
  }
  return tiles;
}

function overlaps(a: Box, b: Box): boolean {
  return a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
}

function union(a: Box, b: Box): Box {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  const right = Math.max(a.left + a.width, b.left + b.width);
  const bottom = Math.max(a.top + a.height, b.top + b.height);
  return { left, top, width: right - left, height: bottom - top };
}

export function boxIoU(a: Box, b: Box): number {
  const x1 = Math.max(a.left, b.left);
  const y1 = Math.max(a.top, b.top);
  const x2 = Math.min(a.left + a.width, b.left + b.width);
  const y2 = Math.min(a.top + a.height, b.top + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter === 0) return 0;
  return inter / (a.width * a.height + b.width * b.height - inter);
}

// Greedy Non-Maximum Suppression: keeps the highest-scoring box and discards overlapping
// duplicates whose IoU exceeds `iouThreshold`.
export function nms(boxes: ScoredBox[], iouThreshold: number): Box[] {
  const sorted = [...boxes].sort((a, b) => b.score - a.score);
  const kept: ScoredBox[] = [];
  for (const candidate of sorted) {
    if (kept.every((k) => boxIoU(k, candidate) <= iouThreshold)) {
      kept.push(candidate);
    }
  }
  return kept.map(({ left, top, width, height }) => ({ left, top, width, height }));
}

// The same target is often caught by more than one overlapping tile — merged here so it gets
// blurred once, not several times over with slightly different, wastefully overlapping boxes.
export function mergeOverlapping(boxes: Box[]): Box[] {
  let merged = boxes;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        if (overlaps(merged[i], merged[j])) {
          const combined = union(merged[i], merged[j]);
          merged = [combined, ...merged.filter((_, k) => k !== i && k !== j)];
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return merged;
}
