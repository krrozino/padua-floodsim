import seed from "../../tests/fixtures/hydro/ana-58790002-synthetic.json" with { type: "json" };
import {
  ANA_POLL_MS,
  ANA_STATION_ID,
  ANA_WINDOW_MS,
  type AnaSnapshot,
} from "./anaContract.ts";
import { normalizeAnaSeries } from "./anaSeries.ts";

const MINUTE_MS = 60_000;
const INTERVAL_MINUTES = 15;
const SAMPLE_COUNT = ANA_WINDOW_MS / (INTERVAL_MINUTES * MINUTE_MS);
const DEMO_OFFSET = "-03:00";
const seededLevels = new Map(seed.map((sample) => [sample.minutesAgo, sample]));

export function createAnaSyntheticSnapshot(
  generatedAt: Date,
  {
    delayMinutes = 0,
    empty = false,
    cadenceMs,
  }: { delayMinutes?: number; empty?: boolean; cadenceMs?: number } = {},
): AnaSnapshot {
  const bucket = Math.floor(generatedAt.getTime() / ANA_POLL_MS) * ANA_POLL_MS;
  const items = empty ? [] : Array.from({ length: SAMPLE_COUNT }, (_, index) => {
    const minutesAgo = 5 + INTERVAL_MINUTES * index;
    const sample = seededLevels.get(minutesAgo);
    const measured = bucket - (minutesAgo + delayMinutes) * MINUTE_MS;
    const localTime = new Date(measured - 180 * MINUTE_MS).toISOString().slice(0, -1);
    return {
      codigoestacao: ANA_STATION_ID,
      Data_Hora_Medicao: localTime,
      Cota_Adotada: sample ? sample.Cota_Adotada : String(140 + (index % 18) * 3),
      Cota_Adotada_Status: sample?.Cota_Adotada_Status ?? "0",
    };
  });
  const snapshot = normalizeAnaSeries(
    { status: "OK", code: 200, items },
    generatedAt,
    DEMO_OFFSET,
    "synthetic",
  );
  if (
    typeof cadenceMs === "number" &&
    Number.isFinite(cadenceMs) &&
    cadenceMs > 0
  ) {
    return { ...snapshot, cadenceMs };
  }
  return snapshot;
}
