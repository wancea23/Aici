"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Link2, Unlink } from "lucide";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";
import { formatDay } from "@/ui/format";
import { providerLabels, type OAuthProvider } from "@/features/oauth/labels";
import { canUnlinkProvider } from "@/features/oauth/decision";
import type { LinkedIdentity } from "@/features/oauth/store";
import { field, ghostButton, inset, tealButton } from "@/features/citizens/profile/tones";

const small =
  "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition-colors disabled:opacity-50";

export default function ConnectedAccountsPanel({
  availableProviders,
  identities,
  hasPassword,
  notice,
}: {
  availableProviders: OAuthProvider[];
  identities: LinkedIdentity[];
  hasPassword: boolean;
  notice?: { tone: "ok" | "error"; text: string } | null;
}) {
  const router = useRouter();
  const [busyProvider, setBusyProvider] = useState<OAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unlinked, setUnlinked] = useState<OAuthProvider | null>(null);
  // the provider being connected or disconnected, while the panel asks for the password (and the 2FA code)
  const [asking, setAsking] = useState<OAuthProvider | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);

  const byProvider = new Map(identities.map((item) => [item.provider, item]));
  const providers: OAuthProvider[] = [
    ...availableProviders,
    ...identities.map((i) => i.provider).filter((p) => !availableProviders.includes(p)),
  ];

  if (providers.length === 0 && hasPassword && !notice) return null;

  const allowUnlink = canUnlinkProvider({ hasPassword, linkedCount: identities.length });

  function closeForm() {
    setAsking(null);
    setPassword("");
    setCode("");
    setNeedCode(false);
    setError(null);
  }

  async function submit(provider: OAuthProvider, linked: boolean) {
    setError(null);
    setBusyProvider(provider);
    const proof = { ...(password ? { password } : {}), ...(code ? { code } : {}) };
    const res = linked
      ? await sendJson("/api/citizen/oauth/unlink", { provider, ...proof })
      : await sendJson(`/api/citizen/oauth/${provider}`, proof);
    if (res.ok && typeof res.data.url === "string") {
      window.location.assign(res.data.url);
      return;
    }
    setBusyProvider(null);
    if (res.data.needCode) setNeedCode(true);
    if (!res.ok) setError(res.data.error ?? `Nu s-a putut ${linked ? "deconecta" : "conecta"} contul.`);
    if (res.data.ok) {
      closeForm();
      setUnlinked(provider);
      router.replace("/profile#setari");
      router.refresh();
    }
  }

  // An account without a password has nothing to type, the server looks how fresh the sign in is.
  function start(provider: OAuthProvider, linked: boolean) {
    closeForm();
    setUnlinked(null);
    if (hasPassword) setAsking(provider);
    else submit(provider, linked);
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Icon node={Link2} className="h-4 w-4 text-slate-400" />
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Conturi conectate
        </h3>
      </div>

      <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        Poți lega contul tău Aici cu Google, Facebook sau GitHub ca să te conectezi mai rapid, fără să creezi conturi
        duplicate.
      </p>

      {notice && (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-xs font-medium ${
            notice.tone === "error"
              ? "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300"
              : "bg-teal-50 text-teal-800 dark:bg-teal-900/30 dark:text-teal-300"
          }`}
        >
          {notice.text}
        </p>
      )}

      {unlinked && (
        <p role="status" className="text-xs text-teal-800 dark:text-teal-300">
          Am deconectat {providerLabels[unlinked]}. Celelalte dispozitive au fost deconectate de la cont.
        </p>
      )}

      {error && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      {providers.length > 0 && (
        <ul className="space-y-2">
          {providers.map((provider) => {
            const linked = byProvider.get(provider);
            const label = providerLabels[provider];
            const verb = linked ? "Deconectează" : "Conectează";
            const busy = linked ? "Se deconectează..." : "Se conectează...";
            return (
              <li
                key={provider}
                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${inset}`}
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">{label}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        linked
                          ? "bg-teal-100 text-teal-900 dark:bg-teal-900/50 dark:text-teal-300"
                          : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200"
                      }`}
                    >
                      {linked ? "Conectat" : "Neconectat"}
                    </span>
                  </div>
                  {linked && (
                    <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400" suppressHydrationWarning>
                      Din {formatDay(linked.linkedAt)}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  disabled={(linked && !allowUnlink) || busyProvider !== null}
                  title={
                    linked && !allowUnlink
                      ? "Setează mai întâi o parolă sau conectează un alt cont înainte de a deconecta ultima metodă."
                      : `${verb} ${label}`
                  }
                  aria-expanded={hasPassword ? asking === provider : undefined}
                  onClick={() => start(provider, Boolean(linked))}
                  className={`${small} ${linked ? ghostButton : tealButton}`}
                >
                  <Icon node={linked ? Unlink : Link2} className="h-3.5 w-3.5" />
                  {busyProvider === provider && !hasPassword ? busy : verb}
                </button>

                {asking === provider && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      submit(provider, Boolean(linked));
                    }}
                    className="w-full space-y-2 pt-1"
                  >
                    <label htmlFor="link-password" className="block text-xs text-slate-600 dark:text-slate-300">
                      Scrie parola contului tău Aici ca să {linked ? "deconectezi" : "conectezi"} {label}.
                      {linked && " Celelalte dispozitive vor fi și ele deconectate de la cont."}
                    </label>
                    <input
                      id="link-password"
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className={`px-3 py-2 ${field}`}
                      autoFocus
                      required
                    />
                    {needCode && (
                      <>
                        <label htmlFor="link-code" className="block text-xs text-slate-600 dark:text-slate-300">
                          Codul din aplicația de autentificare
                        </label>
                        <input
                          id="link-code"
                          autoComplete="one-time-code"
                          value={code}
                          onChange={(e) => setCode(e.target.value)}
                          className={`px-3 py-2 ${field}`}
                          maxLength={32}
                          autoFocus
                          required
                        />
                      </>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <button type="submit" disabled={busyProvider !== null} className={`${small} ${tealButton}`}>
                        {busyProvider === provider ? busy : "Continuă"}
                      </button>
                      <button type="button" onClick={closeForm} className={`${small} ${ghostButton}`}>
                        Renunță
                      </button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!hasPassword && (
        <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          Contul tău nu are încă o parolă locală. Poți alege una oricând din{" "}
          <Link href="/forgot-password" className="font-semibold text-teal-700 underline dark:text-teal-400">
            Ai uitat parola?
          </Link>{" "}
          ca să poți intra și cu email + parolă sau să activezi verificarea în doi pași.
        </p>
      )}
    </section>
  );
}
