import { confirmRoute } from "@/features/two-factor/routes";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

// Turning on two-step sign in, step 2: the first code, then the backup codes.
export const POST = safeRoute((req: Request) => confirmRoute(req, "citizen"));
