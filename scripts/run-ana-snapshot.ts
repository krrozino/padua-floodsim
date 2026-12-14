import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ANA_POLL_MS, isAnaOffset, type AnaSnapshot } from "../lib/hydro/anaContract.ts";
import { resolveAnaDailyQueryCap } from "../lib/hydro/anaScheduleCoordinator.ts";
import { normalizeAnaSeries } from "../lib/hydro/anaSeries.ts";
import { runAnaSharedCollection } from "../lib/hydro/anaSharedCollector.ts";
import { createSqliteAnaSharedStore, resolveAnaSharedStorePath } from "../lib/hydro/anaSharedStore.ts";
import { anaSnapshotLocation, createAnaUpdater } from "../lib/hydro/anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "../lib/hydro/anaSynthetic.ts";
import { createAnaAdapter } from "../lib/hydro/providers/anaAdapter.ts";

const args = new Set(process.argv.slice(2));
const synthetic = args.has("--synthetic");
const observedArg = args.has("--observed");
if (synthetic === observedArg) {
  throw new Error("Selecione exatamente um modo (--synthetic ou --observed).");
}

const sharedStorePath = resolveAnaSharedStorePath();

if (!synthetic) {
  // Modo observado exige coordenação atômica compartilhada por padrão (falha fechado se ausente).
  if (!sharedStorePath) {
    throw new Error("Modo observado exige FLOODSIM_ANA_SHARED_STORE_PATH absoluto para coordenação atômica.");
  }
  const offset = process.env.FLOODSIM_ANA_SOURCE_OFFSET;
  const identifier = process.env.FLOODSIM_ANA_IDENTIFIER;
  const password = process.env.FLOODSIM_ANA_PASSWORD;
  if (!isAnaOffset(offset) || !identifier || !password || process.env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
    throw new Error("Atualizador ANA desativado ou sem configuração operacional verificada.");
  }
  const store = createSqliteAnaSharedStore({ path: sharedStorePath });
  const cap = resolveAnaDailyQueryCap(process.env);
  try {
    do {
      try {
        const result = await runAnaSharedCollection({
          executionId: randomUUID(),
          classification: "observed",
          store,
          dailyQueryCap: cap,
        });
        console.log(`Snapshot ANA (observed): ${result.status}`);
      } catch {
        console.error("Falha ao atualizar snapshot ANA. O último snapshot válido foi preservado.");
        if (args.has("--once")) process.exitCode = 1;
      }
      if (args.has("--once")) break;
      await delay(ANA_POLL_MS);
    } while (true);
  } finally {
    store.close?.();
  }
} else if (sharedStorePath) {
  const fixturePath = process.env.FLOODSIM_ANA_SYNTHETIC_FIXTURE?.trim();
  if (fixturePath && !isAbsolute(fixturePath)) {
    throw new Error("FLOODSIM_ANA_SYNTHETIC_FIXTURE deve ser caminho absoluto.");
  }
  const store = createSqliteAnaSharedStore({ path: sharedStorePath });
  const cap = resolveAnaDailyQueryCap(process.env);
  try {
    do {
      try {
        const result = await runAnaSharedCollection({
          executionId: randomUUID(),
          classification: "synthetic",
          store,
          dailyQueryCap: cap,
          officialCadenceMs: args.has("--ignore-cadence") ? 0 : ANA_POLL_MS,
          collectSnapshot: async () => {
            if (args.has("--failure")) throw new Error("Falha sintética");
            if (fixturePath) {
              const raw = JSON.parse(await readFile(fixturePath, "utf8")) as unknown;
              return normalizeAnaSeries(raw, new Date(), "-03:00", "synthetic");
            }
            return createAnaSyntheticSnapshot(new Date(), {
              delayMinutes: args.has("--stale") ? 90 : 0,
              empty: args.has("--empty"),
            });
          },
        });
        console.log(`Snapshot ANA (synthetic): ${result.status}`);
      } catch {
        console.error("Falha ao atualizar snapshot ANA. O último snapshot válido foi preservado.");
        if (args.has("--once")) process.exitCode = 1;
      }
      if (args.has("--once")) break;
      await delay(ANA_POLL_MS);
    } while (true);
  } finally {
    store.close?.();
  }
} else {
  // Caminho sintético legado com arquivo único
  const location = anaSnapshotLocation();
  if (!location.path || location.classification !== "synthetic") {
    throw new Error("Selecione um modo explícito e configure o caminho absoluto do snapshot.");
  }
  const updater = createAnaUpdater({
    path: location.path,
    classification: "synthetic",
    collect: async () => {
      if (args.has("--failure")) throw new Error("Falha sintética");
      return createAnaSyntheticSnapshot(new Date(), {
        delayMinutes: args.has("--stale") ? 90 : 0,
        empty: args.has("--empty"),
      });
    },
  });
  do {
    try {
      console.log(`Snapshot ANA (synthetic): ${await updater.refresh()}`);
    } catch {
      console.error("Falha ao atualizar snapshot ANA. O último snapshot válido foi preservado.");
      if (args.has("--once")) process.exitCode = 1;
    }
    if (args.has("--once")) break;
    await delay(ANA_POLL_MS);
  } while (true);
}
