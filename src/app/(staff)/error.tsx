"use client";

import { useEffect } from "react";
import { RefreshCw, ServerCrash } from "lucide";
import Icon from "@/ui/Icon";

// Shown instead of Next's English page when a staff page fails, on the server or in the browser. In
// production a server error has only a digest, and it matches the line in the server log.
export default function StaffError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error);
    // A page that failed on the server comes without the layout's theme script.
    try {
      if (localStorage.getItem("aici-theme") === "dark") document.documentElement.classList.add("dark");
    } catch {
      // blocked storage: the page stays light
    }
  }, [error]);

  return (
    <main className="flex min-h-screen w-full items-center justify-center bg-surface px-5">
      <div className="w-full max-w-md rounded-xl border border-outline-variant bg-surface-container-lowest p-space-lg text-center shadow-sm">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-error-container text-on-error-container">
          <Icon node={ServerCrash} className="h-6 w-6" />
        </div>
        <h1 className="mt-4 font-headline-md text-headline-md text-on-surface">Nu am putut afișa pagina</h1>
        <p className="mt-2 font-body-sm text-body-sm text-on-surface-variant">
          Încearcă din nou peste câteva momente. Dacă scriai un mesaj la o sesizare, textul e păstrat în acest tab.
        </p>
        <div className="mt-space-lg flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => retry()}
            className="inline-flex h-11 items-center gap-2 rounded-full bg-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 px-5 font-label-lg text-label-lg text-on-primary shadow-sm transition-all hover:bg-primary-container active:scale-[0.99]"
          >
            <Icon node={RefreshCw} className="h-4 w-4" />
            Încearcă din nou
          </button>
          {/* a full load, since the page that failed can be the panel itself */}
          <a
            href="/dashboard"
            className="rounded font-label-lg text-label-lg text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
          >
            Înapoi la panou
          </a>
        </div>
        {error.digest && (
          <p className="mt-space-lg font-mono text-[11px] text-on-surface-variant">Cod eroare: {error.digest}</p>
        )}
      </div>
    </main>
  );
}
