import type { MetadataRoute } from "next";

// Served at /manifest.webmanifest and linked from every page by Next. It is what lets a phone
// install Aici on the home screen and open it without the browser's address bar.
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Aici: raportează probleme din oraș",
    short_name: "Aici",
    description: "Raportează o problemă din oraș cu o poză și un loc pe hartă.",
    lang: "ro",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#faf8ff",
    theme_color: "#0f766e",
    categories: ["government", "utilities"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      // Android cuts this one to its own shape, so the logo sits inside the middle 80%.
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    // Long press on the installed icon.
    shortcuts: [
      { name: "Raportează o problemă", short_name: "Raportează", url: "/" },
      { name: "Harta sesizărilor", short_name: "Harta", url: "/map" },
    ],
  };
}
