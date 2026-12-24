"use client";

import { useEffect } from "react";

// Starts public/sw.js. Not in development, where it would only get in the way of reloading.
export default function RegisterServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    // The app works the same without it, there is just no offline page.
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
  }, []);
  return null;
}
