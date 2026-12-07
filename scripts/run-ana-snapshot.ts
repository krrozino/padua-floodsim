import { setTimeout as delay } from "node:timers/promises";
import { ANA_POLL_MS, ANA_UNCONFIRMED_OFFSET, isAnaOffset, type AnaSnapshot } from "../lib/hydro/anaContract.ts";
import { normalizeAnaSeries } from "../lib/hydro/anaSeries.ts";
import { anaSnapshotLocation, createAnaUpdater } from "../lib/hydro/anaSnapshot.ts";
import { createAnaSyntheticSnapshot } from "../lib/hydro/anaSynthetic.ts";
import { createAnaAdapter } from "../lib/hydro/providers/anaAdapter.ts";

const location = anaSnapshotLocation();
const args = new Set(process.argv.slice(2));
const synthetic = args.has("--synthetic");
const { classification, path } = location;
if (!path || synthetic === args.has("--observed") ||
    (classification === "synthetic") !== synthetic) {
  throw new Error("Selecione um modo explícito e configure o caminho absoluto do snapshot.");
}

let collect: () => Promise<AnaSnapshot>;
if (synthetic) {
  collect = async () => {
    if (args.has("--failure")) throw new Error("Falha sintética");
    return createAnaSyntheticSnapshot(new Date(), {
      delayMinutes: args.has("--stale") ? 90 : 0,
      empty: args.has("--empty"),
    });
  };
} else {
  const offset = process.env.FLOODSIM_ANA_SOURCE_OFFSET || ANA_UNCONFIRMED_OFFSET;
  const identifier = process.env.FLOODSIM_ANA_IDENTIFIER;
  const password = process.env.FLOODSIM_ANA_PASSWORD;
  if (!isAnaOffset(offset) || !identifier || !password || process.env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
    throw new Error("Atualizador ANA desativado ou sem configuração operacional verificada.");
  }
  const fetchSeries = createAnaAdapter({ identifier, password });
  collect = async () => normalizeAnaSeries(await fetchSeries(), new Date(), offset, "observed");
}

const updater = createAnaUpdater({
  path,
  classification,
  collect,
});

do {
  try {
    console.log(`Snapshot ANA (${classification}): ${await updater.refresh()}`);
  } catch {
    console.error("Falha ao atualizar snapshot ANA. O último snapshot válido foi preservado.");
    if (args.has("--once")) process.exitCode = 1;
  }
  if (args.has("--once")) break;
  await delay(ANA_POLL_MS);
} while (true);