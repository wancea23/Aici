"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, CircleCheck, ShieldCheck } from "lucide";
import AuthCard from "@/ui/AuthCard";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";
import { inputClass, labelClass, linkClass, primaryButton } from "@/ui/themed-styles";

type State = { kind: "ask" } | { kind: "done" } | { kind: "error"; message: string };

// Asks for the password chosen at sign up, then confirms and signs in, so it is typed once like
// before. Someone who gets this email without having signed up doesn't know that password and
// can't turn a stranger's sign up into an account by opening the link.
export default function ConfirmEmail({ token, email }: { token: string; email: string }) {
  const [state, setState] = useState<State>({ kind: "ask" });
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setWrong(null);
    setBusy(true);
    const res = await sendJson("/api/citizen/verify", { token, password });
    setBusy(false);
    if (res.ok) return setState({ kind: "done" });
    const message = res.data.error ?? "A apărut o eroare.";
    // the link still works after a wrong password, a pause or a lost connection
    if (res.data.wrongPassword || res.status === 429 || res.status === 0) return setWrong(message);
    setState({ kind: "error", message });
  }

  if (state.kind === "done") {
    return (
      <AuthCard audience="citizen" title="Email verificat">
        <div className="mb-space-lg flex flex-col items-center rounded-lg bg-secondary-container/20 p-space-md text-center">
          <div className="mb-space-sm flex h-12 w-12 items-center justify-center rounded-full bg-primary text-on-primary shadow-sm">
            <Icon node={CircleCheck} className="h-7 w-7" />
          </div>
          <h2 className="mb-space-xs font-headline-sm text-headline-sm text-on-surface">Adresa ta e confirmată</h2>
          <p className="font-body-sm text-body-sm leading-relaxed text-on-surface-variant">
            Adresa <span className="break-all font-code-sm text-code-sm text-primary">{email}</span> e confirmată.
            Contul tău e gata să urmărească sesizări și să primească actualizări de la primărie.
          </p>
        </div>

        <Link href="/profile" className={`${primaryButton} flex items-center justify-center gap-space-xs`}>
          <span>Mergi la contul tău</span>
          <Icon node={ArrowRight} className="h-[18px] w-[18px]" />
        </Link>

        <div className="mt-space-lg flex items-start gap-space-xs rounded-lg bg-surface-container-low p-space-sm text-left">
          <Icon node={ShieldCheck} className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <p className="font-label-md text-label-md leading-normal text-on-surface-variant">
            Conturile confirmate primesc email de fiecare dată când primăria actualizează o sesizare.
          </p>
        </div>
      </AuthCard>
    );
  }

  if (state.kind === "error") {
    return (
      <AuthCard audience="citizen" title="Nu am putut confirma">
        <p className="font-body-sm text-body-sm text-on-surface-variant">{state.message}</p>
        <p className="mt-space-sm font-body-sm text-body-sm text-on-surface-variant">
          <Link href="/sign-in" className={linkClass}>
            Conectează-te
          </Link>{" "}
          dacă ai confirmat deja, sau{" "}
          <Link href="/sign-up" className={linkClass}>
            înregistrează-te din nou
          </Link>{" "}
          ca să primești alt link.
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard audience="citizen" title="Confirmă emailul">
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <p className="font-body-sm text-body-sm text-on-surface-variant">
          Scrie parola aleasă la înregistrare ca să confirmi adresa{" "}
          <span className="break-all font-medium text-on-surface">{email}</span>.
        </p>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="verify-password" className={labelClass}>
            Parola
          </label>
          <input
            id="verify-password"
            type="password"
            autoComplete="current-password"
            autoFocus
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputClass}
          />
        </div>
        {wrong && (
          <p role="alert" className="font-body-sm text-body-sm text-error">
            {wrong}
          </p>
        )}
        <button type="submit" disabled={busy} className={primaryButton}>
          {busy ? "Se confirmă..." : "Confirmă contul"}
        </button>
        <p className="font-body-sm text-body-sm text-on-surface-variant">
          Nu tu ai făcut înregistrarea sau ai uitat parola?{" "}
          <Link href="/sign-up" className={linkClass}>
            Înregistrează-te din nou
          </Link>
          , iar linkul acesta nu va mai conta.
        </p>
      </form>
    </AuthCard>
  );
}
