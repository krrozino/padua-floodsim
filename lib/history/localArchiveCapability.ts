export function isLocalHistoricalArchiveEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const isHostedServerless = Boolean(
    env.VERCEL?.trim() || env.VERCEL_ENV?.trim(),
  );
  if (isHostedServerless) {
    return false;
  }
  const localDataDir = env.FLOODSIM_LOCAL_HYDRO_DATA_DIR;
  return Boolean(localDataDir && localDataDir.trim().length > 0);
}
