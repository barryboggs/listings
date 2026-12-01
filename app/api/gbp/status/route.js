import { NextResponse } from "next/server";
import { verifyToken } from "@/lib/auth";
import { getGoogleBpStatus, pingGoogleBp } from "@/lib/google-bp";

/**
 * GET /api/gbp/status
 *
 * Live health of the Google Business Profile connection for the header
 * badge and the API Status page.
 *
 * Unless `?skipPing=1`, a cheap authenticated call (list accounts) runs first
 * so a cold worker's badge reflects current truth rather than per-worker
 * cached telemetry.
 *
 * Response: { gbp: { state, configured, hasToken, expiresAt, lastSuccessAt,
 *                    lastErrorAt, lastErrorMessage }, mode }
 *   state: "no_credentials" | "not_connected" | "untested" | "healthy" | "failing"
 *   mode:  "demo" when no credentials are configured, else "live"
 */
export async function GET(request) {
  const token = request.cookies.get("auth-token")?.value;
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await verifyToken(token);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const skipPing = new URL(request.url).searchParams.get("skipPing") === "1";

  let status = await getGoogleBpStatus();
  if (!skipPing && status.configured && status.hasToken) {
    await pingGoogleBp().catch(() => {});
    status = await getGoogleBpStatus();
  }

  return NextResponse.json({
    gbp: status,
    mode: status.state === "no_credentials" ? "demo" : "live",
  });
}
