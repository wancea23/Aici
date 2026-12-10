import { loginCodeRoute } from "@/features/two-factor/routes";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

// The code from the authenticator app, the second sign in step (features/two-factor/routes.ts).
export const POST = safeRoute((req: Request) => loginCodeRoute(req, "citizen"));
