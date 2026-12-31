import { isProtectedPilot } from "./hydroRights.ts";

// Short per-worker burst protection, not the provider's durable daily budget.
// Only requests for an approved protected deployment can reach its database.
export function createHydroReadGuard(limit = 30, clock = Date.now) {
  let resetAt = 0;
  let used = 0;
  return (request: Request, env: Readonly<Record<string, string | undefined>> = process.env) => {
    const mode = env.FLOODSIM_ANA_MODE;
    if (mode !== "observed" && mode !== "synthetic") return 200;
    if (mode === "observed") {
      if (!isProtectedPilot(env)) return 403;
      const origin = request.headers.get("origin");
      const url = new URL(request.url);
      if (origin && origin !== url.origin) return 403;
      if (!env.VERCEL_ENV) {
        const local = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
        if (!local.test(url.host) || !local.test(request.headers.get("host") ?? "") ||
            !/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(request.headers.get("x-forwarded-for") ?? "")) return 403;
      }
    }
    const now = clock();
    if (now >= resetAt) { resetAt = now + 60_000; used = 0; }
    return ++used <= limit ? 200 : 429;
  };
}

export const guardHydroRead = createHydroReadGuard();
