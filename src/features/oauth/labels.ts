// The provider names, apart from providers.ts because the browser needs them too. That file uses
// node:crypto, and a client component importing it sends a copy of the library to every phone.
export const OAUTH_PROVIDERS = ["google", "facebook", "github"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export const providerLabels: Record<OAuthProvider, string> = {
  google: "Google",
  facebook: "Facebook",
  github: "GitHub",
};

export function isOAuthProvider(value: string): value is OAuthProvider {
  return (OAUTH_PROVIDERS as readonly string[]).includes(value);
}
