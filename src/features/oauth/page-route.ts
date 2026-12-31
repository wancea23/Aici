import "server-only";
import { NextResponse } from "next/server";
import { appUrl } from "@/server/mail";
import { safeRoute } from "@/server/http/safe-route";

type Context = { params: Promise<{ provider: string }> };

export function redirectTo(base: string, path: string) {
  return NextResponse.redirect(new URL(path, base), {
    status: 302,
    headers: { "Cache-Control": "no-store" },
  });
}

// Where the code form is, for an account with two-step sign in.
export const codeStepPath = (next: string) => `/sign-in?step=code&next=${encodeURIComponent(next)}`;

// For the start and the return of a social sign in, the two addresses the browser opens itself.
// safeRoute answers an unexpected error in JSON, which there is a white page with no way back.
export function pageRoute(handler: (req: Request, ctx: Context) => Promise<Response>) {
  const safe = safeRoute(handler);
  return async (req: Request, ctx: Context): Promise<Response> => {
    const res = await safe(req, ctx);
    if (res.status !== 500) return res;
    const { provider } = await ctx.params;
    return redirectTo(appUrl(req) ?? new URL(req.url).origin, `/sign-in?oauth_error=provider_error&provider=${provider}`);
  };
}
