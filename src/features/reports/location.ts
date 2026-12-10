export type Coordinates = {
  lat: number;
  lng: number;
};

// Parses the encrypted "lat,lng" string stored in reports.location.
export function parseStoredLocation(raw: string): Coordinates | null {
  const parts = raw.split(",");
  if (parts.length !== 2) return null;

  const latRaw = parts[0].trim();
  const lngRaw = parts[1].trim();
  if (!latRaw || !lngRaw) return null;

  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

  return { lat, lng };
}

export function formatCoords(lat: number, lng: number, precision = 6): string {
  return `${lat.toFixed(precision)}, ${lng.toFixed(precision)}`;
}

export function googleMapsUrl(lat: number, lng: number): string {
  const query = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

export function openStreetMapUrl(lat: number, lng: number): string {
  const latStr = lat.toFixed(6);
  const lngStr = lng.toFixed(6);
  return `https://www.openstreetmap.org/?mlat=${latStr}&mlon=${lngStr}#map=18/${latStr}/${lngStr}`;
}
