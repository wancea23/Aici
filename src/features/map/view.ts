// Which part of the world the public map shows, worked out without MapLibre. The picture shown
// before the map (MapPreview.tsx) and the map itself start from the same view, so nothing moves when
// the map takes over.

export type Place = { lat: number; lng: number };
export type View = Place & { zoom: number };
export type Size = { width: number; height: number };
// A picture of the streets: its middle, its zoom, and its size in CSS pixels at that zoom.
export type Picture = View & Size & { src: string };

// Web Mercator, as in MapLibre: the whole world is 512 px wide at zoom 0 and doubles with each zoom.
const worldSize = (zoom: number) => 512 * 2 ** zoom;
const across = (lng: number) => (lng + 180) / 360;
const down = (lat: number) => (1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2;
const latAt = (y: number) => (Math.atan(Math.exp(Math.PI * (1 - 2 * y))) * 360) / Math.PI - 90;

// The room left around the pins. More at the top, because a pin stands above its place.
const padding = { top: 70, bottom: 30, sides: 40 };
const maxZoom = 15;

// The closest view with all the places in it, the same one MapLibre's fitBounds gives.
export function fitView(places: Place[], { width, height }: Size): View {
  const xs = places.map((p) => across(p.lng));
  const ys = places.map((p) => down(p.lat));
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const room = { x: width - 2 * padding.sides, y: height - padding.top - padding.bottom };
  // one place, or all in a line, divides by 0: that is Infinity, and maxZoom wins
  const scale = Math.min(room.x / (right - left), room.y / (bottom - top));
  const zoom = Math.min(maxZoom, Math.log2(scale / 512));
  const lower = (padding.top - padding.bottom) / 2 / worldSize(zoom);
  return { lng: ((left + right) / 2) * 360 - 180, lat: latAt((top + bottom) / 2 - lower), zoom };
}

// The same view as fitView, for CSS: the page is measured by the browser itself, so the picture is in
// its place before any script runs. globals.css (.map-picture) does the sums with these numbers, all in
// parts of the world: how far the places reach, and where the picture's middle is from theirs.
export function fitInCss(places: Place[], tall: Picture, wide: Picture) {
  const xs = places.map((p) => across(p.lng));
  const ys = places.map((p) => down(p.lat));
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  // CSS can't divide by 0
  const reach = (a: number, b: number) => Math.max(b - a, 1e-9).toFixed(12);
  const part = (px: number, zoom: number) => (px / worldSize(zoom)).toFixed(12);
  return {
    "--reach-x": reach(left, right),
    "--reach-y": reach(top, bottom),
    "--middle-x": (across(tall.lng) - (left + right) / 2).toFixed(12),
    "--middle-y": (down(tall.lat) - (top + bottom) / 2).toFixed(12),
    "--tall-width": part(tall.width, tall.zoom),
    "--tall-height": part(tall.height, tall.zoom),
    "--wide-width": part(wide.width, wide.zoom),
    "--wide-height": part(wide.height, wide.zoom),
  };
}

// Where a place is on the screen, in px from the top left corner.
export function toScreen(place: Place, view: View, { width, height }: Size) {
  const world = worldSize(view.zoom);
  return {
    x: width / 2 + (across(place.lng) - across(view.lng)) * world,
    y: height / 2 + (down(place.lat) - down(view.lat)) * world,
  };
}

// Where the picture goes so its streets are under the pins, or null when it can't be used for this
// view: a part of the screen would stay empty, or it would be enlarged more than 3 times.
export function placePicture(picture: Picture, view: View, size: Size) {
  const scale = 2 ** (view.zoom - picture.zoom);
  const middle = toScreen(picture, view, size);
  const width = picture.width * scale;
  const height = picture.height * scale;
  const left = middle.x - width / 2;
  const top = middle.y - height / 2;
  const covers = left <= 0 && top <= 0 && left + width >= size.width && top + height >= size.height;
  return covers && scale <= 3 ? { left, top, width, height } : null;
}
