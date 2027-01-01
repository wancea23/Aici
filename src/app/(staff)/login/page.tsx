import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import AuthCard from "@/ui/AuthCard";
import LoginForm from "@/ui/LoginForm";
import { linkClass } from "@/ui/themed-styles";
import { currentSession } from "@/features/staff/session";
import { safeNext } from "@/server/http/redirect";

export const metadata: Metadata = { title: "Autentificare" };

// Said after an invitation or a reset link was used. The address only picks one of these texts.
const doneTexts = new Map([
  ["invite", "Contul tău e gata. Autentifică-te cu emailul din invitație și parola aleasă."],
  ["reset", "Parola e schimbată. Autentifică-te cu parola nouă."],
]);

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; done?: string }>;
}) {
  const params = await searchParams;
  const next = safeNext(params.next);
  const done = doneTexts.get(params.done ?? "");

  if (await currentSession()) redirect(next);

  return (
    <AuthCard title="Autentificare" subtitle="Doar pentru angajații primăriei.">
      {done && (
        <p className="mb-5 rounded-lg bg-primary/10 p-space-md font-body-sm text-body-sm text-primary">{done}</p>
      )}
      <LoginForm next={next}>
        <p className="font-body-sm text-body-sm text-on-surface-variant">
          Ai uitat parola? Cere administratorului un link de resetare.
        </p>
      </LoginForm>
      {/* citizens who follow "Panou primărie" end up here, so point them to their own login */}
      <p className="mt-5 rounded-xl bg-surface-container-low p-4 font-body-sm text-body-sm text-on-surface-variant">
        Ești cetățean? Contul tău nu merge aici.{" "}
        <Link href="/sign-in" className={linkClass}>
          Conectează-te ca cetățean
        </Link>
      </p>
    </AuthCard>
  );
}
