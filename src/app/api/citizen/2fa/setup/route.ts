import { setupRoute } from "@/features/two-factor/routes";
import { safeRoute } from "@/server/http/safe-route";

export const runtime = "nodejs";

// Turning on two-step sign in, step 1: password, then the QR code (features/two-factor/routes.ts).
export const POST = safeRoute((req: Request) => setupRoute(req, "citizen"));
