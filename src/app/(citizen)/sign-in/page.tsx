import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import AuthCard from "@/ui/AuthCard";
import LoginForm from "@/ui/LoginForm";
import OAuthButtons from "@/features/oauth/OAuthButtons";
import { oauthErrorMessage } from "@/features/oauth/decision";
import { configuredProviders, isOAuthProvider } from "@/features/oauth/providers";
import { currentLoginChallenge } from "@/features/two-factor/challenge";
import { linkClass } from "@/ui/themed-styles";
import { currentCitizen } from "@/features/citizens/session";
import { safeNext } from "@/server/http/redirect";

export const metadata: Metadata = {
  title: "Conectare",
  description:
    "Intră în contul tău Aici ca să vezi ce s-a făcut cu problemele pe care le-ai raportat.",
};

export default async function CitizenLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; step?: string; oauth_error?: string; provider?: string }>;
}) {
  const params = await searchParams;
  const next = safeNext(params.next, "/");
  const provider = params.provider && isOAuthProvider(params.provider) ? params.provider : undefined;
  const oauthError = oauthErrorMessage(params.oauth_error, provider);

  if (await currentCitizen()) {
    // Most likely from connecting a login, which starts on the profile, so the message is shown there.
    if (oauthError) redirect(`/profile?oauth_error=${encodeURIComponent(params.oauth_error!)}&provider=${provider ?? ""}#setari`);
    redirect(next);
  }

  const hasChallenge = params.step === "code" ? Boolean(await currentLoginChallenge("citizen")) : false;
  const initialStep = hasChallenge ? "code" : "password";
  const providers = configuredProviders();

  return (
    <AuthCard
      audience="citizen"
      title="Conectare"
      subtitle={
        <>
          Nu ai cont?{" "}
          <Link href="/sign-up" className={linkClass}>
            Creează unul
          </Link>
          <span className="mt-0.5 block text-outline">Poți raporta și fără cont.</span>
        </>
      }
    >
      {initialStep === "password" && <OAuthButtons providers={providers} next={next} error={oauthError} />}
      <LoginForm next={next} endpoint="/api/citizen/login" initialStep={initialStep}>
        <Link href="/forgot-password" className={`${linkClass} block py-1`}>
          Ai uitat parola?
        </Link>
        <p className="mt-space-lg pt-space-md font-body-sm text-body-sm text-on-surface-variant">
          Lucrezi la primărie?{" "}
          <Link
            href="/login"
            className="font-label-md text-label-md text-on-surface underline decoration-outline-variant underline-offset-4 transition-colors hover:text-primary"
          >
            Intră pe pagina personalului
          </Link>
          .
        </p>
      </LoginForm>
    </AuthCard>
  );
}
