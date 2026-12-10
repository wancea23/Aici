import type { Metadata } from "next";
import { redirect } from "next/navigation";
import AuthCard from "@/ui/AuthCard";
import LinkAccountForm from "@/features/oauth/LinkAccountForm";
import { currentPendingLink } from "@/features/oauth/store";
import { providerLabels } from "@/features/oauth/providers";
import { currentCitizen } from "@/features/citizens/session";

export const metadata: Metadata = { title: "Conectează contul" };
export const dynamic = "force-dynamic";

export default async function LinkAccountPage() {
  if (await currentCitizen()) redirect("/profile");

  const pending = await currentPendingLink();
  if (!pending || !pending.passwordHash) {
    redirect("/sign-in?oauth_error=state_invalid");
  }

  return (
    <AuthCard
      audience="citizen"
      title={`Conectează cu ${providerLabels[pending.provider]}`}
      subtitle="Pentru a evita conflictele de cont, confirmă parola contului existent."
    >
      <LinkAccountForm provider={pending.provider} maskedEmail={pending.maskedEmail} />
    </AuthCard>
  );
}
