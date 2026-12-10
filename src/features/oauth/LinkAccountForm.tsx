"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Eye, EyeOff, ShieldCheck } from "lucide";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";
import { inputClass, labelClass, linkClass, primaryButton } from "@/ui/themed-styles";
import { providerLabels, type OAuthProvider } from "@/features/oauth/providers";

// Shown when a Google, Facebook, or GitHub login matches an existing email+password account.
// Asking for the existing password (and 2FA code if enabled) prevents OAuth pre-hijacking.
export default function LinkAccountForm({
  provider,
  maskedEmail,
}: {
  provider: OAuthProvider;
  maskedEmail: string;
}) {
  const router = useRouter();
  const label = providerLabels[provider];
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);

    const payload = needCode ? { password, code } : { password };
    const res = await sendJson("/api/citizen/oauth/link", payload);
    if (res.ok && res.data.next) {
      router.push(res.data.next);
      router.refresh();
      return;
    }
    setBusy(false);

    if (res.ok && res.data.needCode) {
      setNeedCode(true);
      return;
    }

    if (res.data.restart) {
      router.push("/sign-in?oauth_error=state_invalid");
      return;
    }
    if (res.data.needCode) {
      setNeedCode(true);
      setCode("");
    }
    setError(res.data.error ?? "A apărut o eroare.");
  }

  async function cancel() {
    setBusy(true);
    await fetch("/api/citizen/oauth/link", { method: "DELETE" }).catch(() => null);
    router.push("/sign-in");
    router.refresh();
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-space-md">
      <div className="flex items-start gap-3 rounded-xl bg-surface-container-low p-4">
        <Icon node={ShieldCheck} className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
        <p className="font-body-sm text-body-sm text-on-surface-variant">
          Există deja un cont Aici cu adresa <strong className="text-on-surface">{maskedEmail}</strong>. Confirmă
          parola contului ca să conectezi și autentificarea cu <strong className="text-on-surface">{label}</strong>.
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="link-password" className={labelClass}>
          Parola contului tău Aici
        </label>
        <div className="relative flex items-center">
          <input
            id="link-password"
            type={reveal ? "text" : "password"}
            autoComplete="current-password"
            autoFocus={!needCode}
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

      {needCode && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="link-code" className={labelClass}>
            Codul din aplicația de autentificare (2FA)
          </label>
          <input
            id="link-code"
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
        </div>
      )}

      {error && (
        <p role="alert" className="font-body-sm text-body-sm text-error">
          {error}
        </p>
      )}

      <button type="submit" disabled={busy} className={`${primaryButton} flex items-center justify-center gap-space-xs`}>
        <span>{busy ? "Se verifică..." : `Confirmă și conectează ${label}`}</span>
        {!busy && <Icon node={ArrowRight} className="h-[18px] w-[18px]" />}
      </button>

      <button type="button" onClick={cancel} disabled={busy} className={`${linkClass} self-start py-1`}>
        Renunță și întoarce-te la conectare
      </button>
    </form>
  );
}
