"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Eye, EyeOff, Smartphone } from "lucide";
import AltchaWidget from "@/ui/AltchaWidget";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";
import { inputClass, labelClass, linkClass, primaryButton } from "@/ui/themed-styles";

// Both logins use it: staff post to /api/auth/login, citizens to /api/citizen/login.
// An account with two-step sign in answers { twoFactor: true }, then the form asks for the
// code from the authenticator app and sends it to the same address + "/code".
export default function LoginForm({
  next,
  endpoint = "/api/auth/login",
  initialStep = "password",
  children,
}: {
  next: string;
  endpoint?: string;
  initialStep?: "password" | "code";
  children?: React.ReactNode;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState(false);
  const [altcha, setAltcha] = useState<string | null>(null);
  // a solved puzzle works once, so the widget is remounted after every attempt
  const [widgetKey, setWidgetKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [step, setStep] = useState<"password" | "code">(initialStep);
  const [code, setCode] = useState("");

  const onAltcha = useCallback((payload: string | null) => {
    setAltcha(payload);
    if (payload) setError(null);
  }, []);

  function signedIn(to: string) {
    router.push(to);
    router.refresh();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (challenge && !altcha) return setError("Bifează verificarea de mai jos.");

    setBusy(true);
    const res = await sendJson(endpoint, { email, password, next, altcha: altcha ?? undefined });
    if (res.ok && res.data.next) return signedIn(res.data.next);
    setBusy(false);
    if (res.ok && res.data.twoFactor) {
      setPassword("");
      return setStep("code");
    }
    setError(res.data.error ?? "A apărut o eroare.");
    if (res.data.challenge) setChallenge(true);
    if (challenge || res.data.challenge) {
      setAltcha(null);
      setWidgetKey((k) => k + 1);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const res = await sendJson(`${endpoint}/code`, { code, next });
    if (res.ok && res.data.next) return signedIn(res.data.next);
    setBusy(false);
    setCode("");
    setError(res.data.error ?? "A apărut o eroare.");
    // the 5 minutes ran out, so the password has to be typed again
    if (res.data.restart) setStep("password");
  }

  if (step === "code") {
    return (
      <form onSubmit={submitCode} className="flex flex-col gap-space-md">
        <div className="flex items-start gap-3 rounded-xl bg-surface-container-low p-4">
          <Icon node={Smartphone} className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
          <p className="font-body-sm text-body-sm text-on-surface-variant">
            Contul are verificarea în doi pași. Deschide aplicația de autentificare (de exemplu
            Microsoft Authenticator) și scrie codul de 6 cifre de la <strong className="text-on-surface">Aici</strong>.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="code" className={labelClass}>
            Codul din aplicație
          </label>
          <input
            id="code"
            inputMode="text"
            autoComplete="one-time-code"
            autoFocus
            required
            maxLength={32}
            placeholder="123456"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className={`${inputClass} font-mono tracking-[0.3em]`}
          />
          <p className="font-body-sm text-body-sm text-outline">
            Ai pierdut telefonul? Scrie unul dintre codurile de rezervă primite la activare.
          </p>
        </div>

        {error && (
          <p role="alert" className="font-body-sm text-body-sm text-error">
            {error}
          </p>
        )}

        <button type="submit" disabled={busy} className={`${primaryButton} flex items-center justify-center gap-space-xs`}>
          <span>{busy ? "Se verifică..." : "Confirmă"}</span>
          {!busy && <Icon node={ArrowRight} className="h-[18px] w-[18px]" />}
        </button>
        <button
          type="button"
          onClick={() => {
            setStep("password");
            setCode("");
            setError(null);
          }}
          className={`${linkClass} self-start py-1`}
        >
          Înapoi la parolă
        </button>
      </form>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-space-md">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="email" className={labelClass}>
          Email
        </label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={inputClass}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="password" className={labelClass}>
          Parolă
        </label>
        <div className="relative flex items-center">
          <input
            id="password"
            type={reveal ? "text" : "password"}
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={`${inputClass} pr-11`}
          />
          <button
            type="button"
            onClick={() => setReveal((v) => !v)}
            aria-label={reveal ? "Ascunde parola" : "Arată parola"}
            className="absolute right-0 flex h-11 w-11 items-center justify-center text-outline transition-colors hover:text-on-surface"
          >
            <Icon node={reveal ? EyeOff : Eye} className="h-5 w-5" />
          </button>
        </div>
      </div>

      {challenge && <AltchaWidget key={widgetKey} onPayload={onAltcha} />}

      {error && (
        <p role="alert" className="font-body-sm text-body-sm text-error">
          {error}
        </p>
      )}

      <button type="submit" disabled={busy} className={`${primaryButton} flex items-center justify-center gap-space-xs`}>
        <span>{busy ? "Se verifică..." : "Intră"}</span>
        {!busy && <Icon node={ArrowRight} className="h-[18px] w-[18px]" />}
      </button>

      {children}
    </form>
  );
}
