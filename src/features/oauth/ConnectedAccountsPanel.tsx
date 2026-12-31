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
  // the provider being connected, while the panel asks for the password (and the 2FA code)
  const [connecting, setConnecting] = useState<OAuthProvider | null>(null);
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

  async function unlink(provider: OAuthProvider) {
    setError(null);
    setUnlinked(null);
    setBusyProvider(provider);
    const res = await sendJson("/api/citizen/oauth/unlink", { provider });
    setBusyProvider(null);
    if (!res.ok) {
      setError(res.data.error ?? "Nu s-a putut deconecta contul.");
      return;
    }
    setUnlinked(provider);
    router.replace("/profile#setari");
    router.refresh();
  }

  function closeForm() {
    setConnecting(null);
    setPassword("");
    setCode("");
    setNeedCode(false);
    setError(null);
  }

  async function connect(provider: OAuthProvider) {
    setError(null);
    setBusyProvider(provider);
    const res = await sendJson(`/api/citizen/oauth/${provider}`, {
      ...(password ? { password } : {}),
      ...(code ? { code } : {}),
    });
    if (res.ok && typeof res.data.url === "string") {
      window.location.assign(res.data.url);
      return;
    }
    setBusyProvider(null);
    if (res.data.needCode) setNeedCode(true);
    if (!res.ok) setError(res.data.error ?? "Nu s-a putut conecta contul.");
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

                {linked ? (
                  <button
                    type="button"
                    disabled={!allowUnlink || busyProvider !== null}
                    title={
                      allowUnlink
                        ? `Deconectează ${label}`
                        : "Setează mai întâi o parolă sau conectează un alt cont înainte de a deconecta ultima metodă."
                    }
                    onClick={() => unlink(provider)}
                    className={`${small} ${ghostButton}`}
                  >
                    <Icon node={Unlink} className="h-3.5 w-3.5" />
                    {busyProvider === provider ? "Se deconectează..." : "Deconectează"}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyProvider !== null}
                    aria-expanded={hasPassword ? connecting === provider : undefined}
                    onClick={() => {
                      closeForm();
                      if (hasPassword) setConnecting(provider);
                      else connect(provider);
                    }}
                    className={`${small} ${tealButton}`}
                  >
                    <Icon node={Link2} className="h-3.5 w-3.5" />
                    Conectează
                  </button>
                )}

                {connecting === provider && !linked && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      connect(provider);
                    }}
                    className="w-full space-y-2 pt-1"
                  >
                    <label htmlFor="link-password" className="block text-xs text-slate-600 dark:text-slate-300">
                      Scrie parola contului tău Aici ca să conectezi {label}.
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
                        {busyProvider === provider ? "Se conectează..." : "Continuă"}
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
