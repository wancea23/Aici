"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Download, Trash2, TriangleAlert } from "lucide";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";
import { field, ghostButton } from "@/features/citizens/profile/tones";
import { CONFIRM_WORD } from "@/features/citizens/confirm-word";
import { clearDraft } from "@/features/reports/draft";

// Sits inside the profile's settings card, so it follows that page's light and dark palette.
const button = `inline-flex h-8 items-center gap-2 rounded-lg px-3 text-xs font-semibold transition-colors disabled:opacity-50 ${ghostButton}`;
const dangerButton =
  "h-8 rounded-lg bg-red-600 px-3 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-red-700 disabled:opacity-50 dark:bg-red-500 dark:hover:bg-red-600";
const labelClass = "mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300";
const inputClass = `px-3 py-2 ${field}`;

export default function AccountData({
  hasPassword = true,
  publicPhotos,
}: {
  hasPassword?: boolean;
  // PUBLIC_DETAILS, the same setting the /privacy page follows
  publicPhotos: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmEmail, setConfirmEmail] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const payload = hasPassword ? { password, confirm } : { email: confirmEmail, confirm };
    const res = await sendJson("/api/citizen/delete", payload);

    if (!res.ok) {
      setBusy(false);
      return setError(res.data.error ?? "A apărut o eroare.");
    }
    clearDraft(); // a report typed before signing in belongs to no account, and "/" would show it
    router.push("/");
    router.refresh();
  }

  return (
    <section className="mt-5 border-t border-slate-100 pt-5 dark:border-slate-700/50">
      <h2 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Datele tale</h2>
      <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        Descarcă tot ce are Aici despre tine: contul, sesizările cu locația exactă, istoricul lor și
        sesiunile deschise. Pozele rămân la linkurile din fișier
        {publicPhotos
          ? ". În perioada beta le poate vedea oricine pe hartă, cât timp sesizarea nu este respinsă."
          : ", pe care le puteți deschide doar tu și primăria."}
      </p>
      <a href="/api/citizen/export" download className={`mt-3 ${button}`}>
        <Icon node={Download} className="h-4 w-4" />
        Descarcă datele mele
      </a>

      <div className="mt-5 rounded-xl border border-red-200 bg-red-50/50 p-4 dark:border-red-700/50 dark:bg-red-900/20">
        <h3 className="flex items-center gap-2 text-xs font-bold text-red-700 dark:text-red-300">
          <Icon node={TriangleAlert} className="h-4 w-4" />
          Șterge contul
        </h3>
        <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          Contul, sesiunile și linkurile de resetare dispar definitiv. Sesizările trimise rămân la
          primărie, care poate lucra la ele, dar fără nicio legătură cu tine.
        </p>

        {!open ? (
          <button type="button" onClick={() => setOpen(true)} className={`mt-3 ${button}`}>
            <Icon node={Trash2} className="h-4 w-4" />
            Vreau să șterg contul
          </button>
        ) : (
          <form onSubmit={submit} className="mt-4 space-y-3">
            {hasPassword ? (
              <div>
                <label htmlFor="delete-password" className={labelClass}>
                  Parola ta
                </label>
                <input
                  id="delete-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={inputClass}
                  required
                />
              </div>
            ) : (
              <div>
                <label htmlFor="delete-email" className={labelClass}>
                  Adresa de email a contului
                </label>
                <input
                  id="delete-email"
                  type="email"
                  autoComplete="email"
                  value={confirmEmail}
                  onChange={(e) => setConfirmEmail(e.target.value)}
                  className={inputClass}
                  required
                />
              </div>
            )}
            <div>
              <label htmlFor="delete-confirm" className={labelClass}>
                Scrie {CONFIRM_WORD} ca să confirmi
              </label>
              <input
                id="delete-confirm"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className={inputClass}
                autoCapitalize="characters"
                required
              />
            </div>
            {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
            <div className="flex flex-wrap items-center gap-3">
              <button type="submit" disabled={busy} className={dangerButton}>
                {busy ? "Se șterge..." : "Șterge definitiv contul"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setPassword("");
                  setConfirmEmail("");
                  setConfirm("");
                  setError(null);
                }}
                className={button}
              >
                Renunță
              </button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
