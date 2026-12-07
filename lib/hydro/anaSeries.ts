import {
  ANA_MAX_ROWS,
  ANA_STATION_ID,
  ANA_UNCONFIRMED_OFFSET,
  ANA_WINDOW_MS,
  type AnaMode,
  type AnaSnapshot,
  type AnaStage,
} from "./anaContract.ts";

function parseCalendar(value: unknown): string {
  if (typeof value !== "string") throw new Error("ANA timestamp missing");
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?$/.exec(value);
  if (!match) throw new Error("ANA timestamp format invalid");
  const local = `${match[1]}T${match[2]}.${(match[3] ?? "").padEnd(3, "0")}`;
  const calendar = new Date(`${local}Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString() !== `${local}Z`) {
    throw new Error("ANA timestamp invalid");
  }
  return local;
}

function anaInstant(value: unknown, offset: string): string {
  const local = parseCalendar(value);
  if (offset === ANA_UNCONFIRMED_OFFSET) return local;
  const instant = new Date(`${local}${offset}`);
  if (!Number.isFinite(instant.getTime())) throw new Error("ANA timestamp invalid");
  return instant.toISOString();
}

export function normalizeAnaSeries(
  payload: unknown,
  retrievedAt: Date,
  sourceOffset: string,
  classification: AnaMode,
): AnaSnapshot {
  const envelope = payload as { status?: unknown; code?: unknown; items?: unknown } | null;
  if (envelope?.status !== "OK" || envelope.code !== 200 ||
      !Array.isArray(envelope.items) || envelope.items.length > ANA_MAX_ROWS) {
    throw new Error("ANA series contract invalid");
  }

  const unconfirmed = sourceOffset === ANA_UNCONFIRMED_OFFSET;
  const retrievedAtMs = retrievedAt.getTime();
  const byInstant = new Map<string, { stage: AnaStage; conflict: boolean }>();
  for (const row of envelope.items) {
    if (!row || row.codigoestacao !== ANA_STATION_ID) throw new Error("ANA station mismatch");
    const measuredAt = anaInstant(row.Data_Hora_Medicao, sourceOffset);
    const updatedAt = row.Data_Atualizacao == null ? null : anaInstant(row.Data_Atualizacao, sourceOffset);
    if (!unconfirmed) {
      const measurement = Date.parse(measuredAt);
      if (measurement > retrievedAtMs) throw new Error("ANA measurement in future");
      if (updatedAt !== null && Date.parse(updatedAt) > retrievedAtMs) {
        throw new Error("ANA revision in future");
      }
      if (measurement < retrievedAtMs - ANA_WINDOW_MS) continue;
    }
    const cota = row.Cota_Adotada;
    const stageM = row.Cota_Adotada_Status === "0" && typeof cota === "string" &&
      /^-?\d+(?:\.\d+)?$/.test(cota) && Number.isFinite(Number(cota)) ? Number(cota) / 100 : null;
    const existing = byInstant.get(measuredAt);
    if (!existing || (updatedAt ?? "") > (existing.stage.updatedAt ?? "")) {
      byInstant.set(measuredAt, { stage: { measuredAt, updatedAt, stageM }, conflict: false });
    } else if (updatedAt === existing.stage.updatedAt && stageM !== existing.stage.stageM) {
      existing.conflict = true;
    }
  }

  return {
    classification,
    stationId: ANA_STATION_ID,
    retrievedAt: retrievedAt.toISOString(),
    sourceOffset,
    rows: [...byInstant.values()].map(({ stage, conflict }) =>
      conflict ? { ...stage, stageM: null } : stage,
    ).sort((a, b) => b.measuredAt.localeCompare(a.measuredAt)),
  };
}