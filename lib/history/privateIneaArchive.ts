import { createHash } from "node:crypto";
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type PrivateIneaVerificationFilter = "all" | "verified" | "unverified";
export type PrivateIneaClassification = "private_inea_archive" | "synthetic_fixture";

export interface PrivateIneaStationSpec {
  readonly stationId: "INEA-213042120" | "INEA-BE7176FE";
  readonly label: string;
  readonly anaFluCrossReference: string;
  readonly officialSha256: string;
  readonly clockNote: string;
}

export const VERIFIED_INEA_STATIONS: Readonly<
  Record<PrivateIneaStationSpec["stationId"], PrivateIneaStationSpec>
> = {
  "INEA-BE7176FE": {
    stationId: "INEA-BE7176FE",
    label: "Ponte Paraoquena",
    anaFluCrossReference: "58789000",
    officialSha256:
      "d22f574fc704832570912411288eb7c3f0a3584ecbf6364c5de8c1c97f009d43",
    clockNote:
      "Guia oficial INEA: até 2014 hora local (BRT/BRST), a partir de 2015 UTC; conflitos de cabeçalho ou transição de horário de verão ficam fora da série UTC.",
  },
  "INEA-213042120": {
    stationId: "INEA-213042120",
    label: "Santo Antônio de Pádua",
    anaFluCrossReference: "58774000",
    officialSha256:
      "c5f96d0ee96fc043c11dd0290fcdb8eb7c6c857d48ca2363c2ded085f4d95bdb",
    clockNote:
      "Guia oficial INEA: até 2014 hora local (BRT/BRST), a partir de 2015 UTC; registros com fuso ambíguo ou sem comprovação ficam fora da série UTC.",
  },
};

const ALLOWED_CLOCK_RULES = [
  "utc_archive",
  "local_brt_to_utc",
  "local_brst_to_utc",
] as const;
const ALLOWED_CLOCK_SQL = ALLOWED_CLOCK_RULES.map((rule) => `'${rule}'`).join(", ");
const ALLOWED_PARSER_VERSIONS = new Set([
  "inea-archive-xlsx-v1",
  "inea-archive-xlsx-v2",
]);

export interface PrivateIneaRow {
  readonly time: string;
  readonly raw: number | null;
  readonly corrected: number | null;
  readonly quality: string | null;
  readonly origin: string | null;
  readonly conflict: number;
  readonly clockRule: string;
  readonly verificationState: "verified" | "unverified";
}

export interface PrivateIneaStationSummary {
  readonly station: string;
  readonly label: string;
  readonly anaFluCrossReference: string;
  readonly coverage: { readonly first: string; readonly last: string };
  readonly unresolvedCount: number;
  readonly classification: PrivateIneaClassification;
}

export interface PrivateIneaDaySummary {
  readonly totalRows: number;
  readonly verifiedRows: number;
  readonly unverifiedRows: number;
  readonly conflictRows: number;
  readonly missingLevelRows: number;
  readonly gapCount: number;
  readonly minStageCm: number | null;
  readonly maxStageCm: number | null;
}

export interface PrivateIneaArchiveResponse {
  readonly station: string;
  readonly label: string;
  readonly anaFluCrossReference: string;
  readonly source: string;
  readonly classification: PrivateIneaClassification;
  readonly authorizationStatus: "blocked_authorization" | "synthetic";
  readonly crosswalkValidated: false;
  readonly clockNote: string;
  readonly unresolvedCount: number;
  readonly yearMismatchCount: number | null;
  readonly coverage: { readonly first: string; readonly last: string };
  readonly date: string;
  readonly verification: PrivateIneaVerificationFilter;
  readonly unit: "cm";
  readonly stations: readonly PrivateIneaStationSummary[];
  readonly summary: PrivateIneaDaySummary;
  readonly rows: readonly PrivateIneaRow[];
}

export interface PrivateIneaDatabaseEntry {
  readonly station: PrivateIneaStationSpec["stationId"];
  readonly label: string;
  readonly anaFluCrossReference: string;
  readonly clockNote: string;
  readonly classification: PrivateIneaClassification;
  readonly unresolvedCount: number;
  readonly yearMismatchCount: number | null;
  readonly coverage: { readonly first: string; readonly last: string };
  readonly db: DatabaseSync;
  readonly queryDayRows: (
    startUtc: string,
    endUtc: string,
    verification: PrivateIneaVerificationFilter,
  ) => PrivateIneaRow[];
}

export function assertPathOutsideGit(targetPath: string): string {
  const resolved = realpathSync(targetPath);
  for (let directory = resolved; ; directory = dirname(directory)) {
    if (existsSync(resolve(directory, ".git"))) {
      throw new Error("Use uma pasta local fora do Git.");
    }
    if (dirname(directory) === directory) return resolved;
  }
}

async function computeSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(filePath)) {
    hash.update(bytes);
  }
  return hash.digest("hex");
}

function hasColumn(db: DatabaseSync, tableOrView: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableOrView})`).all() as Array<{
    name?: string;
  }>;
  return rows.some((row) => row.name === column);
}

function inferVerificationState(
  quality: string | null,
  origin: string | null,
  explicitState?: string | null,
): "verified" | "unverified" {
  const tag = (quality ?? origin ?? "").toLowerCase();
  if (["suspeito", "invalidado", "ausente"].includes(tag)) return "unverified";
  if (explicitState === "verified" || explicitState === "unverified") {
    return explicitState;
  }
  return tag === "ajustado" || tag === "consolidado" ? "verified" : "unverified";
}

/** Keep the importer's audit separate from the count of excluded UTC timestamps. */
export function recordedYearMismatches(sheets: string | undefined): number | null {
  if (!sheets) return null;
  try {
    const report = JSON.parse(sheets);
    if (!report || typeof report !== "object" || Array.isArray(report)) return null;
    const items = Object.values(report) as {year_mismatch?: number}[];
    if (!items.length) return null;
    let count = 0;
    for (const item of items) {
      const n = item?.year_mismatch;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
      count += n;
    }
    return Number.isSafeInteger(count) ? count : null;
  } catch {
    return null;
  }
}

export async function openPrivateIneaArchiveSet(options: {
  readonly pairs: readonly { readonly databasePath: string; readonly expectedSha256: string }[];
  readonly allowSyntheticFixture?: boolean;
}): Promise<Map<string, PrivateIneaDatabaseEntry>> {
  const { pairs, allowSyntheticFixture = false } = options;
  if (pairs.length === 0) {
    throw new Error("Informe pelo menos um par de caminho absoluto e SHA-256 do SQLite.");
  }

  const stations = new Map<string, PrivateIneaDatabaseEntry>();
  let expectedClassification: PrivateIneaClassification | null = null;

  try {
    for (const pair of pairs) {
      if (!pair.databasePath || !isAbsolute(pair.databasePath) || !/^[0-9a-f]{64}$/i.test(pair.expectedSha256)) {
        throw new Error("Informe caminho absoluto e SHA-256 válido do SQLite.");
      }
      const source = assertPathOutsideGit(pair.databasePath);
      const actualSha = await computeSha256(source);
      if (actualSha !== pair.expectedSha256.toLowerCase()) {
        throw new Error("Digest do SQLite divergente.");
      }

      const db = new DatabaseSync(source, { readOnly: true, allowExtension: false });
      try {
        db.exec("PRAGMA trusted_schema = OFF");
        const provenanceRows = db.prepare("SELECT key, value FROM provenance").all() as Array<{
          key: string;
          value: string;
        }>;
        const provenance = Object.fromEntries(provenanceRows.map(({ key, value }) => [key, value]));
        const stationId = provenance.station_id as PrivateIneaStationSpec["stationId"] | undefined;
        const spec = stationId ? VERIFIED_INEA_STATIONS[stationId] : undefined;
        const classification = provenance.classification as PrivateIneaClassification | undefined;
        const allowedClassification =
          classification === "private_inea_archive" ||
          (allowSyntheticFixture && classification === "synthetic_fixture");

        if (
          !spec ||
          !allowedClassification ||
          provenance.unit_normalized !== "cm" ||
          !ALLOWED_PARSER_VERSIONS.has(provenance.parser_version ?? "")
        ) {
          throw new Error("Origem do banco local incompatível com o acervo INEA verificado.");
        }
        if (classification === "private_inea_archive" && provenance.source_sha256 !== spec.officialSha256) {
          throw new Error("Digest oficial do arquivo-fonte INEA divergente.");
        }
        if (expectedClassification && expectedClassification !== classification) {
          throw new Error("Não é permitido misturar acervo privado oficial com fixture sintética.");
        }
        expectedClassification = classification;

        if (stations.has(spec.stationId)) {
          throw new Error(`Estação duplicada nos argumentos: ${spec.stationId}`);
        }

        const coverage = db
          .prepare(
            `SELECT min(timestamp_utc) AS first, max(timestamp_utc) AS last
             FROM source_rows
             WHERE timestamp_utc IS NOT NULL
               AND clock_rule IN (${ALLOWED_CLOCK_SQL})
               AND (level_raw_cm IS NOT NULL OR level_corrected_cm IS NOT NULL)`,
          )
          .get() as { first: string | null; last: string | null } | undefined;

        if (!coverage?.first || !coverage?.last) {
          throw new Error("Série UTC indisponível.");
        }

        const unresolvedRow = db
          .prepare(
            `SELECT count(*) AS count
             FROM source_rows
             WHERE timestamp_utc IS NULL OR clock_rule NOT IN (${ALLOWED_CLOCK_SQL})`,
          )
          .get() as { count?: number } | undefined;

        const hasVerificationCol = hasColumn(db, "normalized", "verification_state");
        const selectVerification = hasVerificationCol
          ? "verification_state"
          : "NULL AS verification_state";

        const dayStmt = db.prepare(
          `SELECT timestamp_utc AS time,
                  level_raw_cm AS raw,
                  level_corrected_cm AS corrected,
                  quality,
                  origin,
                  conflict,
                  clock_rule AS clockRule,
                  ${selectVerification}
           FROM normalized
           WHERE timestamp_utc >= ?
             AND timestamp_utc < ?
             AND clock_rule IN (${ALLOWED_CLOCK_SQL})
           ORDER BY timestamp_utc
           LIMIT 513`,
        );

        stations.set(spec.stationId, {
          station: spec.stationId,
          label: spec.label,
          anaFluCrossReference: spec.anaFluCrossReference,
          clockNote: spec.clockNote,
          classification,
          unresolvedCount: Number(unresolvedRow?.count ?? 0),
          yearMismatchCount: recordedYearMismatches(provenance.sheets),
          coverage: { first: coverage.first, last: coverage.last },
          db,
          queryDayRows(startUtc, endUtc, verification) {
            const rawRows = dayStmt.all(startUtc, endUtc) as Array<{
              time: string;
              raw: number | null;
              corrected: number | null;
              quality: string | null;
              origin: string | null;
              conflict: number;
              clockRule: string;
              verification_state: string | null;
            }>;
            const mapped: PrivateIneaRow[] = rawRows.map((row) => ({
              time: row.time,
              raw: row.raw,
              corrected: row.corrected,
              quality: row.quality,
              origin: row.origin,
              conflict: Number(row.conflict ?? 0),
              clockRule: row.clockRule,
              verificationState:
                row.conflict > 0
                  ? "unverified"
                  : inferVerificationState(row.quality, row.origin, row.verification_state),
            }));
            // Reject truncated days even if applying a filter would hide the overflow.
            if (mapped.length > 512 || verification === "all") return mapped;
            return mapped.filter((row) => row.verificationState === verification);
          },
        });
      } catch (error) {
        db.close();
        throw error;
      }
    }
    return stations;
  } catch (error) {
    for (const entry of stations.values()) {
      entry.db.close();
    }
    throw error;
  }
}

export function summarizePrivateIneaDay(rows: readonly PrivateIneaRow[]): PrivateIneaDaySummary {
  let verifiedRows = 0;
  let unverifiedRows = 0;
  let conflictRows = 0;
  let missingLevelRows = 0;
  let gapCount = 0;
  let minStageCm: number | null = null;
  let maxStageCm: number | null = null;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const verified = !row.conflict &&
      inferVerificationState(row.quality, row.origin, row.verificationState) === "verified";
    if (verified) verifiedRows += 1;
    else unverifiedRows += 1;
    if (row.conflict > 0) conflictRows += 1;
    const effective = row.corrected ?? row.raw;
    if (effective === null) {
      missingLevelRows += 1;
    } else if (verified && Number.isFinite(effective) && effective >= 0) {
      minStageCm = minStageCm === null ? effective : Math.min(minStageCm, effective);
      maxStageCm = maxStageCm === null ? effective : Math.max(maxStageCm, effective);
    }
    if (i > 0) {
      const prevMs = Date.parse(rows[i - 1].time);
      const currMs = Date.parse(row.time);
      if (Number.isFinite(prevMs) && Number.isFinite(currMs) && currMs - prevMs > 900_000) {
        gapCount += 1;
      }
    }
  }

  return {
    totalRows: rows.length,
    verifiedRows,
    unverifiedRows,
    conflictRows,
    missingLevelRows,
    gapCount,
    minStageCm,
    maxStageCm,
  };
}

export function queryPrivateIneaArchive(
  stations: ReadonlyMap<string, PrivateIneaDatabaseEntry>,
  searchParams: URLSearchParams,
): { readonly status: number; readonly body: PrivateIneaArchiveResponse | { readonly error: string } } {
  const allowedKeys = new Set(["station", "date", "verification"]);
  if (
    [...searchParams.keys()].some((key) => !allowedKeys.has(key)) ||
    searchParams.getAll("station").length > 1 ||
    searchParams.getAll("date").length > 1 ||
    searchParams.getAll("verification").length > 1
  ) {
    return { status: 400, body: { error: "invalid_query" } };
  }

  const verificationParam = searchParams.get("verification") ?? "all";
  if (
    verificationParam !== "all" &&
    verificationParam !== "verified" &&
    verificationParam !== "unverified"
  ) {
    return { status: 400, body: { error: "invalid_verification_filter" } };
  }

  const stationSummaries: PrivateIneaStationSummary[] = Array.from(stations.values()).map(
    (entry) => ({
      station: entry.station,
      label: entry.label,
      anaFluCrossReference: entry.anaFluCrossReference,
      coverage: entry.coverage,
      unresolvedCount: entry.unresolvedCount,
      classification: entry.classification,
    }),
  );
  if (stationSummaries.length === 0) {
    return { status: 503, body: { error: "archive_unavailable" } };
  }

  const stationId = searchParams.get("station") ?? stationSummaries[0].station;
  const entry = stations.get(stationId);
  if (!entry) {
    return { status: 400, body: { error: "invalid_station" } };
  }

  const date = searchParams.get("date") ?? entry.coverage.last.slice(0, 10);
  const instant = new Date(`${date}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(instant.getTime()) ||
    instant.toISOString().slice(0, 10) !== date ||
    date < entry.coverage.first.slice(0, 10) ||
    date > entry.coverage.last.slice(0, 10)
  ) {
    return { status: 400, body: { error: "invalid_date" } };
  }

  const end = new Date(instant.getTime() + 86_400_000).toISOString();
  const rows = entry.queryDayRows(
    `${instant.toISOString().slice(0, 19)}Z`,
    `${end.slice(0, 19)}Z`,
    verificationParam,
  );
  if (rows.length > 512) {
    return { status: 422, body: { error: "too_many_rows" } };
  }

  const isSynthetic = entry.classification === "synthetic_fixture";
  return {
    status: 200,
    body: {
      station: entry.station,
      label: entry.label,
      anaFluCrossReference: entry.anaFluCrossReference,
      source: isSynthetic
        ? "INEA · fixture sintética identificada (direitos de redistribuição pendentes)"
        : "INEA · acervo telemétrico privado local",
      classification: entry.classification,
      authorizationStatus: isSynthetic ? "synthetic" : "blocked_authorization",
      crosswalkValidated: false,
      clockNote: entry.clockNote,
      unresolvedCount: entry.unresolvedCount,
      yearMismatchCount: entry.yearMismatchCount,
      coverage: entry.coverage,
      date,
      verification: verificationParam,
      unit: "cm",
      stations: stationSummaries,
      summary: summarizePrivateIneaDay(rows),
      rows,
    },
  };
}
