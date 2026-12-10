import { providerLabels, type OAuthProvider } from "@/features/oauth/providers";

function ProviderIcon({ provider }: { provider: OAuthProvider }) {
  if (provider === "google") {
    return (
      <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] shrink-0" aria-hidden="true">
        <path
          fill="#4285F4"
          d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
        />
        <path
          fill="#34A853"
          d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3a7.17 7.17 0 0 1-10.67-3.77H1.4v3.09A12 12 0 0 0 12 24z"
        />
        <path
          fill="#FBBC05"
          d="M5.39 14.32a7.2 7.2 0 0 1 0-4.64V6.59H1.4a12 12 0 0 0 0 10.82l3.99-3.09z"
        />
        <path
          fill="#EA4335"
          d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.43-3.43C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.4 6.59l3.99 3.09A7.15 7.15 0 0 1 12 4.75z"
        />
      </svg>
    );
  }
  if (provider === "facebook") {
    return (
      <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] shrink-0" aria-hidden="true">
        <path
          fill="#1877F2"
          d="M24 12.07C24 5.41 18.63 0 12 0S0 5.41 0 12.07c0 6.02 4.39 11.01 10.13 11.93v-8.44H7.08v-3.49h3.05V9.41c0-3.03 1.79-4.7 4.54-4.7 1.31 0 2.69.24 2.69.24v2.97h-1.52c-1.49 0-1.96.93-1.96 1.89v2.26h3.33l-.53 3.49h-2.8V24C19.61 23.08 24 18.09 24 12.07z"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="h-[18px] w-[18px] shrink-0 fill-current" aria-hidden="true">
      <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.55v-2.16c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.26 5.67.42.36.79 1.06.79 2.14v3.18c0 .31.21.66.8.55A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
    </svg>
  );
}

// Renders only the OAuth providers whose env vars are configured on this server.
export default function OAuthButtons({
  providers,
  next = "/",
  error,
}: {
  providers: OAuthProvider[];
  next?: string;
  error?: string | null;
}) {
  if (providers.length === 0 && !error) return null;

  const qs = next && next !== "/" ? `?next=${encodeURIComponent(next)}` : "";

  return (
    <div className="mb-space-md flex flex-col gap-space-sm">
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-error/30 bg-error-container/50 px-3.5 py-2.5 font-body-sm text-body-sm text-on-error-container"
        >
          {error}
        </p>
      )}

      {providers.length > 0 && (
        <>
          <div className="flex flex-col gap-2">
            {providers.map((provider) => (
              <a
                key={provider}
                href={`/api/citizen/oauth/${provider}${qs}`}
                className="flex h-11 w-full items-center justify-center gap-2.5 rounded-lg border border-outline-variant bg-surface-container-low px-4 font-label-lg text-label-lg text-on-surface transition-colors hover:border-outline hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <ProviderIcon provider={provider} />
                <span>Continuă cu {providerLabels[provider]}</span>
              </a>
            ))}
          </div>

          <div className="my-1 flex items-center gap-3">
            <span className="h-px flex-1 bg-outline-variant/60" />
            <span className="font-label-md text-label-md text-outline">sau cu email</span>
            <span className="h-px flex-1 bg-outline-variant/60" />
          </div>
        </>
      )}
    </div>
  );
}
