import {
  CircleQuestionMark,
  Construction,
  LightbulbOff,
  TrafficCone,
  Trash,
  TreeDeciduous,
  type IconNode,
} from "lucide";

// The names, colors and icons of reports, for the pages in the browser too. The checks are in
// validation.ts, which brings a whole library with it, so they stay on the server.

export const categories = [
  "groapa",
  "iluminat",
  "gunoi",
  "drum",
  "spatiu_verde",
  "altul",
] as const;

export type Category = (typeof categories)[number];

export const categoryLabels: Record<Category, string> = {
  groapa: "Groapă în drum",
  iluminat: "Iluminat stricat",
  gunoi: "Gunoi",
  drum: "Drum deteriorat",
  spatiu_verde: "Spațiu verde",
  altul: "Altceva",
};

export const categoryIcons: Record<Category, IconNode> = {
  groapa: TrafficCone,
  iluminat: LightbulbOff,
  gunoi: Trash,
  drum: Construction,
  spatiu_verde: TreeDeciduous,
  altul: CircleQuestionMark,
};

export const statuses = ["nou", "in_lucru", "rezolvat", "respins"] as const;

export type Status = (typeof statuses)[number];

export const statusLabels: Record<Status, string> = {
  nou: "Nou",
  in_lucru: "În lucru",
  rezolvat: "Rezolvat",
  respins: "Respins",
};

export const statusColors: Record<Status, string> = {
  nou: "#ef4444",
  in_lucru: "#f59e0b",
  rezolvat: "#14b8a6",
  respins: "#64748b",
};

// Darker shade of each status color, for text on a light tint of it.
export const statusInk: Record<Status, string> = {
  nou: "#b91c1c",
  in_lucru: "#b45309",
  rezolvat: "#0f766e",
  respins: "#475569",
};

// A rectangle around Moldova with a small margin. The map can't leave it and the server
// refuses reports outside it, since no city hall here could act on them.
export const serviceArea = { south: 45.4, north: 48.6, west: 26.5, east: 30.2 };

export const closedStatuses: readonly Status[] = ["rezolvat", "respins"];
