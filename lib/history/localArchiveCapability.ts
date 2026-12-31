export function isLocalHistoricalArchiveEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const isHostedServerless = Boolean(
    env.VERCEL?.trim() || env.VERCEL_ENV?.trim() || env.VERCEL_TARGET_ENV?.trim(),
  );
  if (isHostedServerless) {
    return false;
  }
  const localDataDir = env.FLOODSIM_LOCAL_HYDRO_DATA_DIR;
  return Boolean(localDataDir && localDataDir.trim().length > 0);
}

/** Additional browser boundary for the opt-in loopback server. */
export function isLocalHistoryRequest(headers: Headers): boolean {
  const host = headers.get("host");
  const origin = headers.get("origin");
  const forwardedFor = headers.get("x-forwarded-for");
  const forwardedHost = headers.get("x-forwarded-host");
  return !!host && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host) &&
    (!forwardedHost || forwardedHost === host) &&
    !!forwardedFor && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(forwardedFor) &&
    (!origin || origin === "http://" + host || origin === "https://" + host) &&
    headers.get("sec-fetch-site") === "same-origin" &&
    headers.get("x-floodsim-private") === "local-series";
}
