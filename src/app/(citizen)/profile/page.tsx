import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentCitizen } from "@/features/citizens/session";
import { listReportsForCitizen } from "@/features/reports/queries";
import ProfileView from "@/features/citizens/profile/ProfileView";
import { twoFactorStatus } from "@/features/two-factor/store";

export const metadata: Metadata = { title: "Contul meu" };

export default async function ProfilePage() {
  const citizen = await currentCitizen();
  if (!citizen) redirect("/sign-in?next=/profile");

  const [reports, twoFactor] = await Promise.all([
    listReportsForCitizen(citizen.id),
    twoFactorStatus("citizen", citizen.id),
  ]);
  // eslint-disable-next-line react-hooks/purity -- a server component renders once per request
  return <ProfileView email={citizen.email} reports={reports} twoFactor={twoFactor} now={Date.now()} />;
}
