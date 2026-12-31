import {
  prepareSyntheticAnaHydrograph,
  type RawHydrographPoint,
} from "./hydrographCore.ts";
import { parseHistoricalUtcIso } from "./normalize.ts";
import { isAnaSnapshot } from "../hydro/anaContract.ts";

export const MAX_ANA_DEMO_FILE_BYTES = 256 * 1024;
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readPoint(input: unknown): RawHydrographPoint {
  if (!isObject(input) || typeof input.timestampUtc !== "string") {
    throw new Error("Amostra sem horário UTC.");
  }
  const { stageCm, qualityFlag, timestampUtc } = input;
  if (
    qualityFlag === "missing" && stageCm === null
  ) {
    return { timestampUtc, stageCm, qualityFlag };
  }
  if (
    typeof stageCm !== "number" ||
    !Number.isFinite(stageCm) ||
    stageCm < 0 ||
    (qualityFlag !== "valid" && qualityFlag !== "adjusted" && qualityFlag !== "suspect")
  ) {
    throw new Error("Amostra com cota ou qualidade incompatível.");
  }
  return { timestampUtc, stageCm, qualityFlag };
}

export function readAnaDemoHydrograph(text: string) {
  const snapshot: unknown = JSON.parse(text);
  if (isAnaSnapshot(snapshot) && snapshot.classification === "synthetic") {
    if (snapshot.rows.length < 2 || snapshot.rows.length > 97) throw new Error("Use um recorte sintético de até 97 amostras.");
    const conflicts = new Map(snapshot.conflicts?.map(item => [item.measuredAt, item.candidates]));
    const points = snapshot.rows.slice().reverse().flatMap(row => {
      const candidates = conflicts.get(row.measuredAt);
      return (candidates?.length ? candidates : [row]).map(({ stageM, qcStatus }) => ({
        ...readPoint({
          timestampUtc: row.measuredAt,
          stageCm: stageM === null ? null : stageM * 100,
          qualityFlag: stageM === null ? "missing" : qcStatus !== undefined && qcStatus !== "0" ? "suspect" : "valid",
        }),
        unresolved: row.conflict === true || candidates !== undefined,
      }));
    });
    return prepareSyntheticAnaHydrograph(points);
  }
  if (
    !isObject(snapshot) ||
    snapshot.schemaVersion !== 1 ||
    snapshot.classification !== "synthetic_fixture" ||
    snapshot.stationId !== "RHN-58790002" ||
    snapshot.unit !== "cm" ||
    snapshot.gaugeReference !== "synthetic:RHN-58790002-fixture" ||
    snapshot.cadenceMinutes !== 15 ||
    !Array.isArray(snapshot.points) ||
    snapshot.points.length < 2 ||
    snapshot.points.length > 97
  ) {
    throw new Error("Selecione o JSON sintético gerado pelo importador ANA.");
  }

  const points = snapshot.points.map(readPoint);
  let firstTime: number | null = null;
  let previousTime = -Infinity;
  for (const point of points) {
    const time = parseHistoricalUtcIso(point.timestampUtc);
    if (time === null || time <= previousTime) {
      throw new Error("O JSON deve conter horários UTC únicos em ordem crescente.");
    }
    firstTime ??= time;
    if (time - firstTime > MAX_WINDOW_MS) {
      throw new Error("Use um recorte de até 24 horas.");
    }
    previousTime = time;
  }

  return prepareSyntheticAnaHydrograph(points);
}
