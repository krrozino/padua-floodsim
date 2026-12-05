import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ANA_POLL_MS, isAnaOffset } from "../lib/hydro/anaContract.ts";
import { normalizeAnaSeries } from "../lib/hydro/anaSeries.ts";
import { anaSnapshotLocation, createAnaUpdater } from "../lib/hydro/anaSnapshot.ts";
import { createAnaAdapter } from "../lib/hydro/providers/anaAdapter.ts";

const location = anaSnapshotLocation();
const args = new Set(process.argv.slice(2));
const synthetic = args.has("--synthetic");
const { classification, path } = location;
if (!path || synthetic === args.has("--observed") ||
    (classification === "synthetic") !== synthetic) {
  throw new Error("Selecione um modo explícito e configure o caminho absoluto do snapshot.");
}

let sourceOffset: string;
let fetchSeries: () => Promise<unknown>;
if (synthetic) {
  sourceOffset = "-03:00";
  const fixture = JSON.parse(await readFile(new URL(
    "../tests/fixtures/hydro/ana-58790002-synthetic.json", import.meta.url,
  ), "utf8"));
  fetchSeries = async () => {
    if (args.has("--failure")) throw new Error("Falha sintética");
    const formatter = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "medium", hourCycle: "h23",
    });
    const now = Date.now();
    return {
      status: "OK",
      code: 200,
      items: args.has("--empty") ? [] : fixture.map(({ minutesAgo, ...row }: { minutesAgo: number }) => ({
        ...row,
        Data_Hora_Medicao: formatter.format(now - (minutesAgo + (args.has("--stale") ? 90 : 0)) * 60_000),
      })),
    };
  };
} else {
  const offset = process.env.FLOODSIM_ANA_SOURCE_OFFSET;
  const identifier = process.env.FLOODSIM_ANA_IDENTIFIER;
  const password = process.env.FLOODSIM_ANA_PASSWORD;
  if (!isAnaOffset(offset) || !identifier || !password || process.env.FLOODSIM_ENABLE_ANA_UPDATER !== "true") {
    throw new Error("Atualizador ANA desativado ou sem configuração operacional verificada.");
  }
  sourceOffset = offset;
  fetchSeries = createAnaAdapter({ identifier, password });
}

const updater = createAnaUpdater({
  path,
  classification,
  async collect() {
    const payload = await fetchSeries();
    return normalizeAnaSeries(payload, new Date(), sourceOffset, classification);
  },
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