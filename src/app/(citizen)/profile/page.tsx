import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { findCitizenById } from "@/features/citizens/accounts";
import { currentCitizen } from "@/features/citizens/session";
import { oauthErrorMessage } from "@/features/oauth/decision";
import { configuredProviders, isOAuthProvider, providerLabels } from "@/features/oauth/providers";
import { listCitizenIdentities } from "@/features/oauth/store";
import { listReportsForCitizen } from "@/features/reports/queries";
import ProfileView from "@/features/citizens/profile/ProfileView";
import { twoFactorStatus } from "@/features/two-factor/store";

export const metadata: Metadata = { title: "Contul meu" };

export default async function ProfilePage({
  searchParams,
}: {
  searchParams: Promise<{ oauth_linked?: string; oauth_error?: string; provider?: string }>;
}) {
  const citizen = await currentCitizen();
  if (!citizen) redirect("/sign-in?next=/profile");

  const [params, reports, twoFactor, account, identities] = await Promise.all([
    searchParams,
    listReportsForCitizen(citizen.id),
    twoFactorStatus("citizen", citizen.id),
    findCitizenById(citizen.id),
    listCitizenIdentities(citizen.id),
  ]);

  let oauthNotice: { tone: "ok" | "error"; text: string } | null = null;
  if (params.oauth_linked && isOAuthProvider(params.oauth_linked)) {
    oauthNotice = {
      tone: "ok",
      text: `Contul tău a fost conectat cu ${providerLabels[params.oauth_linked]}.`,
    };
  } else if (params.oauth_error) {
    const provider = params.provider && isOAuthProvider(params.provider) ? params.provider : undefined;
    const text = oauthErrorMessage(params.oauth_error, provider);
    if (text) oauthNotice = { tone: "error", text };
  }

  return (
    <ProfileView
      email={citizen.email}
      reports={reports}
      twoFactor={twoFactor}
      hasPassword={Boolean(account?.password_hash)}
      identities={identities}
      availableProviders={configuredProviders()}
      oauthNotice={oauthNotice}
      // eslint-disable-next-line react-hooks/purity -- a server component renders once per request
      now={Date.now()}
    />
  );
}
