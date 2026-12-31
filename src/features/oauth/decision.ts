import { providerLabels, type OAuthProvider } from "@/features/oauth/labels";

export type OAuthErrorCode =
  | "cancelled"
  | "state_invalid"
  | "provider_error"
  | "too_many"
  | "not_configured"
  | "unverified_email"
  | "other_provider_exists"
  | "provider_already_bound"
  | "linked_to_other"
  | "session_required";

export type OAuthLoginDecision =
  | { action: "sign_in"; userId: string; twoFactor: boolean }
  | { action: "create_user" }
  | { action: "require_password_link"; userId: string }
  | { action: "reject"; error: OAuthErrorCode };

export type OAuthLinkDecision =
  | { action: "link" }
  | { action: "already_linked_self" }
  | { action: "reject"; error: OAuthErrorCode };

// Decides what happens when a citizen finishes signing in with Google, Facebook or GitHub.
// Rules to prevent OAuth pre-hijacking and account conflicts:
// 1. Always look up by immutable (provider, provider_user_hash) first; returning users keep
//    working even if they later change or hide their email at the provider.
// 2. Never auto-link a new provider onto an existing email account silently:
//    - If the existing account has a password, require confirming that password first.
//    - If the existing account was created through another social provider (no password), ask
//      the user to sign in with their original method and link the new provider from /profile.
// 3. Never create a brand-new account without a confirmed email address.
export function decideOAuthLogin(input: {
  existingIdentityUser: { id: string; twoFactor: boolean } | null;
  emailOwner: { id: string; localAuth: boolean; alreadyHasProvider: boolean } | null;
  email: string | null;
  emailVerified: boolean;
}): OAuthLoginDecision {
  if (input.existingIdentityUser) {
    return {
      action: "sign_in",
      userId: input.existingIdentityUser.id,
      twoFactor: input.existingIdentityUser.twoFactor,
    };
  }

  if (!input.email || !input.emailVerified) {
    return { action: "reject", error: "unverified_email" };
  }

  if (!input.emailOwner) {
    return { action: "create_user" };
  }

  if (input.emailOwner.alreadyHasProvider) {
    return { action: "reject", error: "provider_already_bound" };
  }

  if (input.emailOwner.localAuth) {
    return { action: "require_password_link", userId: input.emailOwner.id };
  }

  return { action: "reject", error: "other_provider_exists" };
}

// Decides what happens when an already signed-in citizen connects a provider from /profile.
export function decideOAuthLink(input: {
  currentUserId: string;
  existingIdentityUserId: string | null;
  alreadyHasProvider: boolean;
}): OAuthLinkDecision {
  if (input.existingIdentityUserId) {
    if (input.existingIdentityUserId === input.currentUserId) {
      return { action: "already_linked_self" };
    }
    return { action: "reject", error: "linked_to_other" };
  }

  if (input.alreadyHasProvider) {
    return { action: "reject", error: "provider_already_bound" };
  }

  return { action: "link" };
}

// A citizen must always keep at least one way to sign back in (either a password or another
// linked provider) so disconnecting a provider can never lock them out of their account.
export function canUnlinkProvider(input: { hasPassword: boolean; linkedCount: number }): boolean {
  const methods = (input.hasPassword ? 1 : 0) + input.linkedCount;
  return methods > 1;
}

// Masks an address for display on the password-confirmation linking screen without leaking it
// in full (e.g. "andrei@gmail.com" -> "an***@gmail.com").
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function oauthErrorMessage(code: string | undefined, provider?: OAuthProvider): string | null {
  if (!code) return null;
  const label = provider ? providerLabels[provider] : "furnizorul ales";
  switch (code) {
    case "cancelled":
      return `Ai anulat conectarea cu ${label}.`;
    case "state_invalid":
      return "Sesiunea de conectare a expirat sau nu mai este valabilă. Încearcă din nou.";
    case "provider_error":
      return `Nu am putut finaliza conectarea cu ${label}. Încearcă din nou.`;
    case "too_many":
      return "Prea multe încercări. Mai încearcă peste cel mult 15 minute sau intră cu email și parolă.";
    case "not_configured":
      return `Conectarea cu ${label} nu este activă momentan.`;
    case "unverified_email":
      return `Contul tău ${label} nu are o adresă de email confirmată. Confirmă emailul acolo sau creează un cont cu email și parolă.`;
    case "other_provider_exists":
      return `Există deja un cont Aici cu această adresă, creat printr-o altă metodă de conectare. Intră cu metoda inițială și conectează ${label} din Setări cont (sau alege o parolă din „Ai uitat parola?”).`;
    case "provider_already_bound":
      return `Contul Aici are deja un alt cont ${label} conectat. Deconectează-l mai întâi din Setări cont.`;
    case "linked_to_other":
      return `Acest cont ${label} este deja conectat la un alt cont Aici.`;
    case "session_required":
      return "Trebuie să fii conectat în cont ca să legi o metodă nouă de autentificare.";
    default:
      return "Nu am putut finaliza conectarea. Încearcă din nou.";
  }
}
