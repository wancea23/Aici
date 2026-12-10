import { disableRoute } from "@/features/two-factor/routes";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

// Turning off two-step sign in: password and a code.
export const POST = safeRoute((req: Request) => disableRoute(req, "citizen"));
