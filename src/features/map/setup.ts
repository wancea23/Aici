import * as maplibregl from "maplibre-gl";
import { mapOrNull } from "@/features/map/map-or-null";

// Shared by every map in the app. Browser only: import it from components loaded with ssr: false.

// The bundler breaks MapLibre's own worker lookup, see src/app/maplibre.
maplibregl.setWorkerUrl(`/maplibre/${maplibregl.getVersion()}/maplibre-gl-worker.mjs`);

const streetsStyle = "https://tiles.openfreemap.org/styles/bright";
export const chisinau: [number, number] = [28.8638, 47.0105];

// What every map starts with: nothing but the color the streets are drawn on.
const emptyStyle: maplibregl.MapOptions["style"] = {
  version: 8,
  sources: {},
  layers: [{ id: "background", type: "background", paint: { "background-color": "#f8f4f0" } }],
};
// The full credits come with the streets and take the place of this one. With no text at all the (i)
// button would show up later and push the buttons next to it.
const credits = { compact: true, customAttribution: "OpenFreeMap" };
// After this long without a single piece of the streets, the person is told. A slow phone needs 10 s.
const streetsLateMs = 15_000;

// MapLibre throws when the browser has no WebGL2 (an old phone, graphics acceleration turned off).
// Thrown inside an effect, that takes the whole page down, so every map is made here and the caller
// shows MapUnavailable when it gets null. onStreets runs (maybe more than once) when the streets are
// drawn, when they fail, and when the map moves before that.
export function createMap(options: maplibregl.MapOptions, onStreets = () => {}): maplibregl.Map | null {
  const m = mapOrNull(() => new maplibregl.Map({ ...options, style: emptyStyle, attributionControl: credits }));
  if (!m) return null;
  // the credits start folded into the (i) button, open they cover half of a small map
  m.getContainer().querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  m.once("movestart", onStreets);
  addStreets(m, onStreets);
  return m;
}

// The streets come from openfreemap.org, which can be slow or down. MapLibre can't move a map that
// has no style, so the map runs on the empty one until theirs is here. Our pins, the popups and the
// zoom work the whole time.
function addStreets(m: maplibregl.Map, onStreets: () => void) {
  const note = document.createElement("p");
  note.className =
    "maplibregl-ctrl max-w-[15rem] rounded-lg bg-surface-container-lowest px-3 py-2 font-body-sm text-body-sm text-on-surface shadow";
  note.setAttribute("role", "status");
  note.hidden = true;
  m.addControl({ onAdd: () => note, onRemove: () => note.remove() }, "bottom-left");

  const tell = () => {
    note.hidden = false;
    note.textContent = "Harta de fundal nu se încarcă acum. Pinurile și zoomul merg.";
  };
  const late = setTimeout(tell, streetsLateMs);
  const failed = (e: maplibregl.ErrorEvent) => {
    console.error("map streets", e.error);
    tell();
    onStreets();
  };
  const arrived = (e: maplibregl.MapSourceDataEvent) => {
    if (!e.tile) return;
    m.off("sourcedata", arrived);
    m.off("error", failed);
    clearTimeout(late);
    note.hidden = true;
    m.once("idle", onStreets);
  };
  m.on("error", failed);
  m.on("sourcedata", arrived);
  m.on("remove", () => clearTimeout(late));

  m.setStyle(streetsStyle, { transformStyle: romanianLabels });
}

// The style prefers English street names. We want the Romanian ones. Changed before anything is
// drawn, so the labels are not worked out twice.
const romanianLabels: maplibregl.TransformStyleFunction = (_, style) => {
  for (const layer of style.layers) {
    if (layer.type !== "symbol" || !layer.layout) continue;
    const field = layer.layout["text-field"];
    if (field && JSON.stringify(field).includes("name")) {
      layer.layout["text-field"] = ["coalesce", ["get", "name:ro"], ["get", "name"]];
    }
  }
  return style;
};
