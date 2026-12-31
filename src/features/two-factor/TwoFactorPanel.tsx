"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Copy, Download, ShieldCheck, ShieldOff, Smartphone } from "lucide";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";
import { formatDay } from "@/ui/format";
import { dangerButton, inputClass, labelClass, secondaryButton } from "@/ui/themed-styles";
import { field, ghostButton, inset, tealButton } from "@/features/citizens/profile/tones";
import type { TwoFactorStatus } from "@/features/two-factor/store";

// Turning two-step sign in on and off, on the citizen's profile and on the staff account page.
// The two pages have their own palettes, so the panel takes its class names from one of these.
const small = "inline-flex h-8 items-center gap-2 rounded-lg px-3 text-xs font-semibold transition-colors disabled:opacity-50";
const looks = {
  citizen: {
    heading: "text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400",
    text: "text-xs leading-relaxed text-slate-600 dark:text-slate-300",
    strong: "font-semibold text-slate-900 dark:text-slate-100",
    label: "mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300",
    input: `px-3 py-2 ${field}`,
    button: `${small} ${ghostButton}`,
    primary: `${small} ${tealButton}`,
    danger: `${small} bg-red-600 text-white shadow-sm hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-600`,
    box: `rounded-xl border p-4 ${inset}`,
    error: "text-xs text-red-600 dark:text-red-400",
    on: "bg-teal-100 text-teal-900 dark:bg-teal-900/50 dark:text-teal-300",
    off: "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200",
  },
  staff: {
    heading: "font-label-lg text-label-lg text-on-surface",
    text: "font-body-sm text-body-sm text-on-surface-variant",
    strong: "font-semibold text-on-surface",
    label: labelClass,
    input: inputClass,
    button: `inline-flex items-center gap-2 ${secondaryButton}`,
    primary:
      "inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 font-label-lg text-label-lg text-on-primary shadow-sm transition-colors hover:bg-primary-container hover:text-on-primary-container disabled:opacity-50",
    danger: `inline-flex items-center gap-2 ${dangerButton}`,
    box: "rounded-xl bg-surface-container-low p-4",
    error: "font-body-sm text-body-sm text-error",
    on: "bg-secondary-container text-on-secondary-container",
    off: "bg-surface-container-high text-on-surface-variant",
  },
};

type Setup = { key: string; uri: string; qr: { size: number; path: string } };
type Phase = "idle" | "password" | "scan" | "codes" | "disable";

// The QR code from the server as one SVG path, black on white: phone cameras read dark on
// light, so it stays like this in dark mode too.
function QrCode({ size, path }: Setup["qr"]) {
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="h-48 w-48 rounded-lg"
      role="img"
      aria-label="Cod QR pentru aplicația de autentificare"
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}

function saveAsFile(codes: string[]) {
  const text = [
    "Aici - coduri de rezervă pentru verificarea în doi pași",
    "Fiecare cod merge o singură dată, în locul codului din aplicație.",
    "",
    ...codes,
    "",
  ].join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "aici-coduri-de-rezerva.txt";
  link.click();
  URL.revokeObjectURL(url);
}

export default function TwoFactorPanel({
  api,
  status,
  look,
  hasPassword = true,
}: {
  api: "/api/citizen/2fa" | "/api/auth/2fa";
  status: TwoFactorStatus;
  look: keyof typeof looks;
  hasPassword?: boolean;
}) {
  const s = looks[look];
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [copied, setCopied] = useState<"key" | "codes" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function reset(next: Phase = "idle") {
    setPhase(next);
    setPassword("");
    setCode("");
    setError(null);
    setBusy(false);
  }

  async function post(path: string, body: unknown) {
    setError(null);
    setBusy(true);
    const res = await sendJson(`${api}/${path}`, body);
    setBusy(false);
    if (!res.ok) setError(res.data.error ?? "A apărut o eroare.");
    // already on or already off (another tab, or a lost answer), so the page shows an old state
    if (res.status === 409) router.refresh();
    return res.ok ? res.data : null;
  }

  async function startSetup(e: React.FormEvent) {
    e.preventDefault();
    const data = await post("setup", { password });
    if (!data) return;
    setSetup(data as unknown as Setup);
    reset("scan");
  }

  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    const data = await post("confirm", { code });
    if (!data) return setCode("");
    setCodes(data.codes as string[]);
    setSetup(null);
    reset("codes");
    router.refresh();
  }

  async function disable(e: React.FormEvent) {
    e.preventDefault();
    const data = await post("disable", { password, code });
    if (!data) return setCode("");
    reset();
    router.refresh();
  }

  async function copy(text: string, what: "key" | "codes") {
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopied(what);
    setTimeout(() => setCopied(null), 2000);
  }

  const cancel = (
    <button type="button" onClick={() => reset()} className={s.button}>
      Renunță
    </button>
  );
  const errorLine = error && (
    <p role="alert" className={s.error}>
      {error}
    </p>
  );

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Icon node={status.enabled ? ShieldCheck : ShieldOff} className="h-4 w-4 text-outline" />
        <h3 className={s.heading}>Verificarea în doi pași</h3>
        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${status.enabled ? s.on : s.off}`}>
          {status.enabled ? "Activă" : "Oprită"}
        </span>
      </div>

      {phase === "idle" && !status.enabled && (
        <>
          <p className={s.text}>
            La conectare, pe lângă parolă, îți cerem și un cod de 6 cifre din aplicația de
            autentificare de pe telefon (Microsoft Authenticator, Google Authenticator sau alta).
            Cine îți află parola tot nu poate intra în cont.
          </p>
          {hasPassword ? (
            <button type="button" onClick={() => reset("password")} className={s.primary}>
              <Icon node={Smartphone} className="h-4 w-4" />
              Activează
            </button>
          ) : (
            <p className={s.text}>
              Pentru a activa verificarea în doi pași, setează mai întâi o parolă din{" "}
              <Link href="/forgot-password" className="font-semibold underline">
                Ai uitat parola?
              </Link>
              .
            </p>
          )}
        </>
      )}

      {phase === "idle" && status.enabled && (
        <>
          <p className={s.text}>
            Activă din {status.since ? formatDay(status.since) : "-"}. La fiecare conectare îți cerem
            codul din aplicație. Coduri de rezervă rămase:{" "}
            <span className={s.strong}>{status.codesLeft} din 10</span>. Dacă nu le mai ai, dezactivează
            și activează din nou ca să primești altele.
          </p>
          {status.codesLeft <= 3 && <p className={s.error}>Îți rămân puține coduri de rezervă.</p>}
          <button type="button" onClick={() => reset("disable")} className={s.button}>
            <Icon node={ShieldOff} className="h-4 w-4" />
            Dezactivează
          </button>
        </>
      )}

      {phase === "password" && (
        <form onSubmit={startSetup} className="space-y-3">
          <p className={s.text}>Mai întâi confirmă că ești tu.</p>
          <div>
            <label htmlFor="tf-password" className={s.label}>
              Parola ta
            </label>
            <input
              id="tf-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={s.input}
            />
          </div>
          {errorLine}
          <div className="flex flex-wrap gap-3">
            <button type="submit" disabled={busy} className={s.primary}>
              {busy ? "Se verifică..." : "Continuă"}
            </button>
            {cancel}
          </div>
        </form>
      )}

      {phase === "scan" && setup && (
        <form onSubmit={confirm} className="space-y-4">
          <ol className={`list-decimal space-y-1 pl-5 ${s.text}`}>
            <li>
              Deschide aplicația de autentificare și apasă <span className={s.strong}>+</span>, apoi{" "}
              <span className={s.strong}>Alt cont</span> (în Microsoft Authenticator) sau{" "}
              <span className={s.strong}>Scanează un cod QR</span>.
            </li>
            <li>Scanează codul de mai jos.</li>
            <li>Scrie aici codul de 6 cifre pe care îl arată aplicația pentru Aici.</li>
          </ol>

          <div className={`flex flex-col items-center gap-3 sm:flex-row sm:items-start ${s.box}`}>
            <QrCode {...setup.qr} />
            <div className="min-w-0 space-y-2">
              <p className={s.text}>Nu merge scanarea? Scrie cheia de mână în aplicație:</p>
              <code className={`block break-all font-mono text-sm tracking-wider ${s.strong}`}>{setup.key}</code>
              <button type="button" onClick={() => copy(setup.key.replace(/\s/g, ""), "key")} className={s.button}>
                <Icon node={copied === "key" ? Check : Copy} className="h-4 w-4" />
                {copied === "key" ? "Copiată" : "Copiază cheia"}
              </button>
              <p className={s.text}>
                Ești chiar pe telefon?{" "}
                <a href={setup.uri} className="font-semibold underline underline-offset-2">
                  Deschide direct în aplicație
                </a>
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="tf-code" className={s.label}>
              Codul din aplicație
            </label>
            <input
              id="tf-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]{6,7}"
              maxLength={7}
              required
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className={`${s.input} max-w-[12rem] font-mono tracking-[0.3em]`}
            />
          </div>
          {errorLine}
          <div className="flex flex-wrap gap-3">
            <button type="submit" disabled={busy} className={s.primary}>
              {busy ? "Se verifică..." : "Activează"}
            </button>
            {cancel}
          </div>
        </form>
      )}

      {phase === "codes" && (
        <div className="space-y-3">
          <p className={s.text}>
            <span className={s.strong}>Gata, verificarea în doi pași e activă.</span> Celelalte
            dispozitive au fost deconectate. Păstrează aceste 10 coduri de rezervă într-un loc sigur
            (pe hârtie sau într-un manager de parole): dacă pierzi telefonul, fiecare cod te lasă să
            intri o singură dată. Nu le mai arătăm niciodată.
          </p>
          <ul className={`grid grid-cols-2 gap-x-6 gap-y-1 font-mono text-sm ${s.box} ${s.strong}`}>
            {codes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-3">
            <button type="button" onClick={() => copy(codes.join("\n"), "codes")} className={s.button}>
              <Icon node={copied === "codes" ? Check : Copy} className="h-4 w-4" />
              {copied === "codes" ? "Copiate" : "Copiază"}
            </button>
            <button type="button" onClick={() => saveAsFile(codes)} className={s.button}>
              <Icon node={Download} className="h-4 w-4" />
              Descarcă .txt
            </button>
            <button
              type="button"
              onClick={() => {
                setCodes([]);
                reset();
              }}
              className={s.primary}
            >
              Le-am salvat
            </button>
          </div>
        </div>
      )}

      {phase === "disable" && (
        <form onSubmit={disable} className="space-y-3">
          <p className={s.text}>
            Fără verificarea în doi pași, contul se deschide doar cu parola. Confirmă cu parola și
            un cod din aplicație (sau un cod de rezervă).
          </p>
          <div>
            <label htmlFor="tf-off-password" className={s.label}>
              Parola ta
            </label>
            <input
              id="tf-off-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={s.input}
            />
          </div>
          <div>
            <label htmlFor="tf-off-code" className={s.label}>
              Codul din aplicație
            </label>
            <input
              id="tf-off-code"
              autoComplete="one-time-code"
              maxLength={32}
              required
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className={`${s.input} max-w-[16rem] font-mono tracking-[0.2em]`}
            />
          </div>
          {errorLine}
          <div className="flex flex-wrap gap-3">
            <button type="submit" disabled={busy} className={s.danger}>
              {busy ? "Se verifică..." : "Dezactivează"}
            </button>
            {cancel}
          </div>
        </form>
      )}
    </section>
  );
}
