import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function scratchRoot() {
  const override = process.env.FLOODSIM_TEST_SCRATCH;
  if (override) {
    // The argument also appears in Node's filesystem permission flags.
    const scratch = realpathSync(override);
    if (!/^[a-z]:\\_tmp\\floodsim-[\w-]+(?:\\[\w-]+)*$/i.test(scratch) ||
        resolve(override).toLowerCase() !== scratch.toLowerCase()) {
      throw new Error("Use a dedicated, existing floodsim-* directory under the volume's _tmp.");
    }
    return scratch;
  }

  const scratch = resolve("D:/programations/_tmp/floodsim");
  if (resolve(process.env.NUGET_SCRATCH ?? "").toLowerCase() !== join(scratch, "nuget").toLowerCase()) {
    throw new Error("Load the FloodSim profile or set FLOODSIM_TEST_SCRATCH.");
  }
  return scratch;
}

export function preparePilot(directoryVariable: string, prefix: string) {
  if (process.env.VERCEL || process.env.VERCEL_ENV ||
      [".env", ".env.local", ".env.production", ".env.production.local"].some(name => existsSync(name))) {
    throw new Error("The synthetic pilot requires a local checkout without Next.js environment files.");
  }
  // Prevent accidental writes to an inherited archive or PostgreSQL destination.
  for (const key of Object.keys(process.env)) {
    if (/^FLOODSIM_(ANA_|LOCAL_|ENABLE_|PRIVATE_INEA)/i.test(key)) delete process.env[key];
  }
  const scratch = scratchRoot();
  process.env.TEMP = process.env.TMP = scratch;
  process.env.FLOODSIM_ENABLE_LIVE_INEA = "false";
  // Playwright reloads its config in each worker. Only the controller owns
  // directory creation, even when the caller has set a directory variable.
  const directory = process.env.TEST_WORKER_INDEX === undefined
    ? mkdtempSync(join(scratch, prefix))
    : process.env[directoryVariable];
  if (!directory || dirname(realpathSync(directory)).toLowerCase() !== scratch.toLowerCase() ||
      !basename(directory).startsWith(prefix) || realpathSync(directory).toLowerCase() !== directory.toLowerCase()) {
    throw new Error("Invalid synthetic pilot directory.");
  }
  process.env[directoryVariable] = directory;
  return directory;
}

export function pilotNodeArgs(writableDirectory?: string): string[] {
  return [
    "--permission",
    "--allow-fs-read=*",
    "--allow-addons",
    ...(writableDirectory ? ["--allow-fs-write=" + writableDirectory] : []),
    "--require",
    "./tests/fixtures/hydro/read-only-runtime.cjs",
  ];
}
