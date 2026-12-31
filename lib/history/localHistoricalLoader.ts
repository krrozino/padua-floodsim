import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import candidateEventsManifest from "../../data/metadata/hydrology/candidate_events.json" with { type: "json" };
import {
  getHistoricalEventById,
  getStationReferenceById,
} from "./catalog.ts";
import type { HistoricalStationId } from "./contract.ts";
import {
  prepareHydrograph,
  type PreparedHydrographResult,
  type RawHydrographPoint,
  type TimestampConflict,
} from "./hydrographCore.ts";
import { parseHistoricalUtcIso } from "./normalize.ts";
import { permitsHydro } from "../hydro/hydroRights.ts";
import { isLocalHistoricalArchiveEnabled } from "./localArchiveCapability.ts";

interface RunManifestProcessedEntry {
  readonly relative_path: string;
  readonly record_count: number;
  readonly bytes: number;
  readonly sha256: string;
}

interface RunManifest {
  readonly processed_outputs: readonly RunManifestProcessedEntry[];
}

export type LocalHistoricalSeriesResult =
  | {
      readonly status: "ready";
      readonly eventId: string;
      readonly stationId: HistoricalStationId;
      readonly sourceFile: string;
      readonly sourceSha256: string;
      readonly classification: "processed";
      readonly canExport: false;
      readonly crosswalkValidated: false;
      readonly datumContinuityVerified: false;
      readonly hydrograph: Extract<PreparedHydrographResult, { status: "ready" }>;
    }
  | {
      readonly status: "unavailable";
      readonly eventId: string;
      readonly stationId: string;
      readonly reasonCode:
        | "blocked_local_data"
        | "blocked_authorization"
        | "unavailable_source_gap"
        | "insufficient_points_no_fabrication"
        | "invalid_timestamps_or_station"
        | "manifest_integrity_failed";
      readonly message: string;
      readonly crosswalkValidated: false;
      readonly conflicts: readonly TimestampConflict[];
      readonly unresolvedConflictCount: number;
    };

export interface LoadLocalHistoricalSeriesOptions {
  readonly eventId: string;
  readonly stationId: string;
  readonly localDataDir?: string;
  readonly manifestPath?: string;
  readonly browserProjection?: true;
}

const STATION_CSV_RELATIVE_PATHS: Readonly<
  Partial<Record<HistoricalStationId, string>>
> = {
  "RHN-58790002": "data/processed/hydrology/58790002_normalized.csv",
  "RHN-58788600": "data/processed/hydrology/58788600_normalized.csv",
  "RHN-58770000": "data/processed/hydrology/58770000_normalized.csv",
};

const ALIGNED_HOURLY_RELATIVE_PATH =
  "data/processed/hydrology/aligned_hourly_rio_pomba.csv";

const VALID_HISTORICAL_STATION_IDS = new Set<string>([
  "RHN-58790002",
  "INEA-213042120",
  "RHN-58788600",
  "RHN-58770000",
  "INEA-58789000",
]);

// Bounded cache of verified file checksums keyed by `${filePath}|${size}|${mtimeMs}`.
const MAX_VERIFIED_CACHE_ENTRIES = 16;
const verifiedShaCache = new Map<string, string>();

function unavailableResult(
  eventId: string,
  stationId: string,
  reasonCode: Extract<LocalHistoricalSeriesResult, { status: "unavailable" }>["reasonCode"],
  message: string,
  conflicts: readonly TimestampConflict[] = [],
): LocalHistoricalSeriesResult {
  return {
    status: "unavailable",
    eventId,
    stationId,
    reasonCode,
    message,
    crosswalkValidated: false,
    conflicts,
    unresolvedConflictCount: conflicts.length,
  };
}

function isWithinDirectory(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return (
    rel !== "" &&
    !path.isAbsolute(rel) &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`)
  );
}

async function resolveLocalProcessedFile(
  localDataDir: string,
  relativeManifestPath: string,
): Promise<string | null> {
  const resolvedRoot = path.resolve(localDataDir);
  const rootStat = await stat(resolvedRoot).catch(() => null);
  if (!rootStat?.isDirectory()) return null;

  const basename = path.basename(relativeManifestPath);
  const subPathFromDataRoot = relativeManifestPath.replace(/^data[/\\]/, "");
  const candidates = [
    path.resolve(resolvedRoot, subPathFromDataRoot),
    path.resolve(resolvedRoot, relativeManifestPath),
    path.resolve(resolvedRoot, basename),
  ];

  for (const candidate of candidates) {
    if (!isWithinDirectory(resolvedRoot, candidate)) continue;
    const fileStat = await lstat(candidate).catch(() => null);
    if (fileStat && !fileStat.isSymbolicLink() && fileStat.isFile()) {
      return candidate;
    }
  }
  return null;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(/*turbopackIgnore: true*/ filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyManifestEntryIntegrity(
  filePath: string,
  manifestEntry: RunManifestProcessedEntry,
): Promise<boolean> {
  const fileStat = await lstat(filePath).catch(() => null);
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return false;
  }
  if (fileStat.size !== manifestEntry.bytes) {
    return false;
  }
  const cacheKey = `${filePath}|${fileStat.size}|${fileStat.mtimeMs}`;
  const cachedSha = verifiedShaCache.get(cacheKey);
  if (cachedSha !== undefined) {
    return cachedSha === manifestEntry.sha256;
  }
  const actualSha = await computeFileSha256(filePath);
  if (verifiedShaCache.size >= MAX_VERIFIED_CACHE_ENTRIES) {
    const oldestKey = verifiedShaCache.keys().next().value;
    if (oldestKey !== undefined) verifiedShaCache.delete(oldestKey);
  }
  verifiedShaCache.set(cacheKey, actualSha);
  return actualSha === manifestEntry.sha256;
}

function parseCsvLine(line: string): string[] {
  if (!line.includes('"')) {
    return line.split(",");
  }
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function mapCsvQualityFlagsToHydrographFlag(
  rawFlags: string,
): "valid" | "adjusted" | "suspect" {
  const tokens = rawFlags
    .split(/[;,]/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (
    tokens.some((t) => t.includes("flatline") || t.includes("suspect") || t.includes("spike"))
  ) {
    return "suspect";
  }
  if (tokens.some((t) => t.includes("adjusted") || t === "revised")) {
    return "adjusted";
  }
  return "valid";
}

async function readManifest(manifestPath?: string): Promise<RunManifest | null> {
  const resolved =
    manifestPath ??
    path.resolve(process.cwd(), "data/metadata/hydrology/run_manifest.json");
  try {
    const raw = await readFile(/*turbopackIgnore: true*/ resolved, "utf8");
    const parsed = JSON.parse(raw) as Partial<RunManifest>;
    if (!parsed || !Array.isArray(parsed.processed_outputs)) return null;
    return parsed as RunManifest;
  } catch {
    return null;
  }
}

async function streamStationWindowFromCsv(
  filePath: string,
  windowStartMs: number,
  windowEndMs: number,
  stationId: HistoricalStationId,
): Promise<RawHydrographPoint[]> {
  const stream = createReadStream(/*turbopackIgnore: true*/ filePath, {
    encoding: "utf8",
  });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  const stageRows: {
    timestampUtc: string;
    epochMs: number;
    stageCm: number | null;
    qualityFlag: RawHydrographPoint["qualityFlag"];
    unresolved: boolean;
  }[] = [];
  const rainByEpoch = new Map<number, number | null>();
  const dischargeByEpoch = new Map<number, number | null>();

  let colVariable = -1;
  let colUtc = -1;
  let colValue = -1;
  let colFlags = -1;
  let colUnit = -1;
  let colStation = -1;
  let colProvider = -1;
  let colClassification = -1;
  let isHeader = true;

  try {
    for await (const line of rl) {
      if (!line) continue;
      const fields = parseCsvLine(line);
      if (isHeader) {
        isHeader = false;
        colVariable = fields.indexOf("variable");
        colUtc = fields.indexOf("timestamp_utc_iso");
        colValue = fields.indexOf("value_normalized");
        colFlags = fields.indexOf("quality_flags");
        colStation = fields.indexOf("station_id");
        colUnit = fields.indexOf("unit_normalized");
        colProvider = fields.indexOf("provider");
        colClassification = fields.indexOf("classification");
        if ([colVariable, colUtc, colValue, colFlags, colStation, colUnit, colProvider, colClassification].includes(-1)) {
          throw new Error("CSV schema invalid");
        }
        continue;
      }

      const variable = fields[colVariable];
      if (variable !== "stage_cm" && variable !== "rainfall_mm" && variable !== "discharge_m3s") continue;

      const utcRaw = fields[colUtc];
      const epochMs = parseHistoricalUtcIso(utcRaw);
      if (epochMs === null || epochMs < windowStartMs || epochMs > windowEndMs) {
        continue;
      }

      const unit = variable === "stage_cm" ? "cm" : variable === "rainfall_mm" ? "mm" : "m3/s";
      if (fields[colStation] !== stationId.slice(4) || fields[colUnit] !== unit ||
          fields[colProvider] !== "ANA_RHN_SOAP" || fields[colClassification] !== "observed") {
        throw new Error("CSV station, provenance or unit mismatch");
      }
      const rawValue = fields[colValue]?.trim();
      const rawFlags = fields[colFlags] ?? "";
      const unresolved = rawFlags.includes("duplicate_conflict");
      const numValue =
        rawValue === "" || rawValue === undefined ? null : Number(rawValue);
      const validNum =
        numValue !== null && Number.isFinite(numValue) && numValue >= 0
          ? numValue
          : null;

      if (variable === "stage_cm") {
        if (validNum === null) {
          stageRows.push({
            timestampUtc: utcRaw,
            epochMs,
            stageCm: null,
            qualityFlag: "missing",
            unresolved,
          });
        } else {
          stageRows.push({
            timestampUtc: utcRaw,
            epochMs,
            stageCm: validNum,
            qualityFlag: mapCsvQualityFlagsToHydrographFlag(rawFlags),
            unresolved,
          });
        }
      } else {
        const values = variable === "rainfall_mm" ? rainByEpoch : dischargeByEpoch;
        const conflicting = unresolved || rawFlags.includes("conflicting") ||
          (values.has(epochMs) && values.get(epochMs) !== validNum);
        values.set(epochMs, conflicting ? null : validNum);
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return stageRows.map((row) => {
    return {
      timestampUtc: row.timestampUtc,
      stageCm: row.stageCm,
      rainMm: rainByEpoch.get(row.epochMs) ?? null,
      dischargeM3s: dischargeByEpoch.get(row.epochMs) ?? null,
      unresolved: row.unresolved,
      qualityFlag: row.qualityFlag,
    };
  });
}

export async function loadLocalHistoricalSeries(
  options: LoadLocalHistoricalSeriesOptions,
): Promise<LocalHistoricalSeriesResult> {
  const { eventId, stationId } = options;

  if (!VALID_HISTORICAL_STATION_IDS.has(stationId)) {
    return unavailableResult(
      eventId,
      stationId,
      "invalid_timestamps_or_station",
      "Identificador de estação histórico inválido.",
    );
  }
  const typedStationId = stationId as HistoricalStationId;

  const event = getHistoricalEventById(eventId);
  if (!event) {
    return unavailableResult(
      eventId,
      stationId,
      "invalid_timestamps_or_station",
      "Evento histórico não encontrado no catálogo.",
    );
  }

  const observation = event.stationObservations.find(
    (obs) => obs.stationId === typedStationId,
  );
  if (!observation) {
    return unavailableResult(
      eventId,
      stationId,
      "invalid_timestamps_or_station",
      "Estação não associada a este evento no catálogo.",
    );
  }

  if (!typedStationId.startsWith("RHN-") || observation.seriesAvailability === "blocked_authorization") {
    return unavailableResult(
      eventId,
      stationId,
      "blocked_authorization",
      "Redistribuição e carregamento da série contínua bloqueados até confirmação formal das condições institucionais de uso (#6, #37, #46).",
    );
  }

  if (observation.seriesAvailability === "unavailable_source_gap") {
    return unavailableResult(
      eventId,
      stationId,
      "unavailable_source_gap",
      "Série temporal indisponível na fonte original para este evento (lacuna crítica ou travamento de sensor).",
    );
  }

  if (observation.availability !== "verified_telemetry") {
    return unavailableResult(
      eventId,
      stationId,
      "unavailable_source_gap",
      "O evento não possui série telemétrica subdiária verificada para esta estação (apenas pico documental ou cobertura insuficiente).",
    );
  }

  const isHostedServerless = Boolean(
    process.env.VERCEL?.trim() || process.env.VERCEL_ENV?.trim() || process.env.VERCEL_TARGET_ENV?.trim(),
  );
  if (isHostedServerless) {
    return unavailableResult(
      eventId,
      stationId,
      "blocked_local_data",
      "BLOCKED_LOCAL_DATA: leitura de séries históricas em diretório local está desativada no ambiente serverless hospedado.",
    );
  }
  const localDataDir =
    options.localDataDir ?? process.env.FLOODSIM_LOCAL_HYDRO_DATA_DIR;
  if (!localDataDir || localDataDir.trim().length === 0) {
    return unavailableResult(
      eventId,
      stationId,
      "blocked_local_data",
      "BLOCKED_LOCAL_DATA: FLOODSIM_LOCAL_HYDRO_DATA_DIR não está configurado neste ambiente.",
    );
  }

  const relativeCsvPath = STATION_CSV_RELATIVE_PATHS[typedStationId];
  if (!relativeCsvPath) {
    return unavailableResult(
      eventId,
      stationId,
      "blocked_local_data",
      "Estação sem arquivo local processado mapeado no manifesto.",
    );
  }

  const manifest = await readManifest(options.manifestPath);
  const manifestEntry = manifest?.processed_outputs.find(
    (item) => item.relative_path === relativeCsvPath,
  );
  if (!manifestEntry) {
    return unavailableResult(
      eventId,
      stationId,
      "manifest_integrity_failed",
      "Manifesto de integridade (run_manifest.json) ausente ou sem entrada para esta estação.",
    );
  }

  const csvFilePath = await resolveLocalProcessedFile(
    localDataDir,
    relativeCsvPath,
  );
  if (!csvFilePath) {
    return unavailableResult(
      eventId,
      stationId,
      "blocked_local_data",
      "BLOCKED_LOCAL_DATA: arquivo processado não encontrado no diretório local configurado.",
    );
  }

  const integrityOk = await verifyManifestEntryIntegrity(
    csvFilePath,
    manifestEntry,
  );
  if (!integrityOk) {
    return unavailableResult(
      eventId,
      stationId,
      "manifest_integrity_failed",
      "Falha de verificação de integridade SHA-256/tamanho contra run_manifest.json.",
    );
  }

  const station = getStationReferenceById(typedStationId);
  if (!station?.nominalCadenceMinutes) {
    return unavailableResult(
      eventId,
      stationId,
      "invalid_timestamps_or_station",
      "Estação sem cadência nominal configurada.",
    );
  }

  let windowStartMs = Date.parse(`${event.startDateIso}T00:00:00Z`);
  let windowEndMs = Date.parse(`${event.endDateIso}T23:59:59.999Z`);
  if (event.candidateEventId) {
    const candidate = candidateEventsManifest.events.find(
      (item) => item.event_id === event.candidateEventId,
    );
    if (candidate) {
      const candStart = Date.parse(candidate.start_utc);
      const candEnd = Date.parse(candidate.end_utc);
      if (Number.isFinite(candStart)) {
        windowStartMs = Math.min(windowStartMs, candStart);
      }
      if (Number.isFinite(candEnd)) {
        windowEndMs = Math.max(windowEndMs, candEnd);
      }
    }
  }

  let rawPoints: RawHydrographPoint[];
  try {
    rawPoints = await streamStationWindowFromCsv(csvFilePath, windowStartMs, windowEndMs, typedStationId);
  } catch {
    return unavailableResult(eventId, stationId, "manifest_integrity_failed",
      "Não foi possível verificar a estrutura, estação, procedência e unidades do arquivo processado.");
  }

  // Remove unrelated variables before building segments, extrema and conflict records.
  if (options.browserProjection) {
    const scope = { provider: "ana", dataset: "historical", stationId: typedStationId.slice(4) } as const;
    const rain = permitsHydro({ ...scope, variable: "rain" }, "research");
    const flow = permitsHydro({ ...scope, variable: "flow" }, "research");
    rawPoints = rawPoints.map(row => ({
      ...row,
      rainMm: rain ? row.rainMm : null,
      dischargeM3s: flow ? row.dischargeM3s : null,
    }));
  }
  const prepared = prepareHydrograph(rawPoints, {
    stationId: station.id,
    stationName: station.shortName,
    nativeStageUnit: station.nativeStageUnit,
    nominalCadenceMinutes: station.nominalCadenceMinutes,
    retrospectiveThresholds: station.retrospectiveThresholds.map((item) => ({...item, stationId: station.id})),
  });

  if (prepared.status !== "ready") {
    return unavailableResult(
      eventId,
      stationId,
      prepared.reasonCode,
      prepared.message,
      prepared.conflicts,
    );
  }

  return {
    status: "ready",
    eventId,
    stationId: typedStationId,
    sourceFile: path.basename(manifestEntry.relative_path),
    sourceSha256: manifestEntry.sha256,
    classification: "processed",
    canExport: false,
    crosswalkValidated: false,
    datumContinuityVerified: false,
    hydrograph: prepared,
  };
}

export interface AlignedHourlyRow {
  readonly timestampUtc: string;
  readonly paduaStageCm: number | null;
  readonly braunaStageCm: number | null;
  readonly braunaFlatline: boolean;
  readonly cataguasesStageCm: number | null;
}

export async function loadAlignedHourlyWindow(options: {
  readonly startUtc: string;
  readonly endUtc: string;
  readonly localDataDir?: string;
  readonly manifestPath?: string;
}): Promise<
  | {
      readonly status: "ready";
      readonly crosswalkValidated: false;
      readonly sourceFile: string;
      readonly sourceSha256: string;
      readonly rows: readonly AlignedHourlyRow[];
    }
  | {
      readonly status: "unavailable";
      readonly reasonCode:
        | "blocked_local_data"
        | "invalid_timestamps_or_station"
        | "manifest_integrity_failed";
      readonly message: string;
      readonly crosswalkValidated: false;
    }
> {
  const startMs = parseHistoricalUtcIso(options.startUtc);
  const endMs = parseHistoricalUtcIso(options.endUtc);
  if (startMs === null || endMs === null || endMs < startMs) {
    return {
      status: "unavailable",
      reasonCode: "invalid_timestamps_or_station",
      message: "Janela UTC inválida para leitura alinhada.",
      crosswalkValidated: false,
    };
  }

  const isHostedServerless = Boolean(
    process.env.VERCEL?.trim() || process.env.VERCEL_ENV?.trim() || process.env.VERCEL_TARGET_ENV?.trim(),
  );
  if (isHostedServerless) {
    return {
      status: "unavailable",
      reasonCode: "blocked_local_data",
      message:
        "BLOCKED_LOCAL_DATA: leitura de séries históricas em diretório local está desativada no ambiente serverless hospedado.",
      crosswalkValidated: false,
    };
  }
  const localDataDir =
    options.localDataDir ?? process.env.FLOODSIM_LOCAL_HYDRO_DATA_DIR;
  if (!localDataDir || localDataDir.trim().length === 0) {
    return {
      status: "unavailable",
      reasonCode: "blocked_local_data",
      message:
        "BLOCKED_LOCAL_DATA: FLOODSIM_LOCAL_HYDRO_DATA_DIR não está configurado neste ambiente.",
      crosswalkValidated: false,
    };
  }

  const manifest = await readManifest(options.manifestPath);
  const manifestEntry = manifest?.processed_outputs.find(
    (item) => item.relative_path === ALIGNED_HOURLY_RELATIVE_PATH,
  );
  if (!manifestEntry) {
    return {
      status: "unavailable",
      reasonCode: "manifest_integrity_failed",
      message: "Manifesto sem entrada para aligned_hourly_rio_pomba.csv.",
      crosswalkValidated: false,
    };
  }

  const filePath = await resolveLocalProcessedFile(
    localDataDir,
    ALIGNED_HOURLY_RELATIVE_PATH,
  );
  if (!filePath) {
    return {
      status: "unavailable",
      reasonCode: "blocked_local_data",
      message: "aligned_hourly_rio_pomba.csv não encontrado no diretório local.",
      crosswalkValidated: false,
    };
  }

  const integrityOk = await verifyManifestEntryIntegrity(filePath, manifestEntry);
  if (!integrityOk) {
    return {
      status: "unavailable",
      reasonCode: "manifest_integrity_failed",
      message: "Falha de integridade SHA-256 para aligned_hourly_rio_pomba.csv.",
      crosswalkValidated: false,
    };
  }

  const stream = createReadStream(/*turbopackIgnore: true*/ filePath, {
    encoding: "utf8",
  });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const rows: AlignedHourlyRow[] = [];
  let isHeader = true;
  let colUtc = -1;
  let colPadua = -1;
  let colBrauna = -1;
  let colBraunaFlat = -1;
  let colCataguases = -1;

  try {
    for await (const line of rl) {
      if (!line) continue;
      const fields = parseCsvLine(line);
      if (isHeader) {
        isHeader = false;
        colUtc = fields.indexOf("timestamp_utc_iso");
        colPadua = fields.indexOf("padua_stage_cm");
        colBrauna = fields.indexOf("brauna_stage_cm");
        colBraunaFlat = fields.indexOf("brauna_stage_flatline");
        colCataguases = fields.indexOf("cataguases_stage_cm");
        if (colUtc < 0 || colPadua < 0 || colBrauna < 0 || colCataguases < 0) {
          throw new Error("Aligned CSV schema invalid");
        }
        continue;
      }
      const ts = fields[colUtc];
      const ms = parseHistoricalUtcIso(ts);
      if (ms === null || ms < startMs || ms > endMs) continue;
      const parseCell = (idx: number): number | null => {
        const raw = fields[idx];
        if (!raw) return null;
        const num = Number(raw);
        return Number.isFinite(num) && num >= 0 ? num : null;
      };
      rows.push({
        timestampUtc: ts,
        paduaStageCm: parseCell(colPadua),
        braunaStageCm: parseCell(colBrauna),
        braunaFlatline: colBraunaFlat >= 0 && fields[colBraunaFlat] === "1",
        cataguasesStageCm: parseCell(colCataguases),
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    status: "ready",
    crosswalkValidated: false,
    sourceFile: manifestEntry.relative_path,
    sourceSha256: manifestEntry.sha256,
    rows,
  };
}

const LOCAL_SERIES_EVENT_ID_PATTERN = /^HIST-\d{4}-\d{2}-\d{2}$/;
const LOCAL_SERIES_NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function handleLocalSeriesRequest(
  params: URLSearchParams,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly manifestPath?: string },
): Promise<{
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}> {
  const keys = [...params.keys()];
  const hasInvalidKey = keys.some(
    (key) => key !== "eventId" && key !== "stationId",
  );
  if (
    hasInvalidKey ||
    params.getAll("eventId").length !== 1 ||
    params.getAll("stationId").length !== 1
  ) {
    return {
      status: 400,
      headers: LOCAL_SERIES_NO_STORE_HEADERS,
      body: {
        error: "invalid_history_query",
        message: "Parâmetros permitidos: eventId e stationId (exatos).",
      },
    };
  }

  const eventId = params.get("eventId") ?? "";
  const stationId = params.get("stationId") ?? "";
  if (
    !LOCAL_SERIES_EVENT_ID_PATTERN.test(eventId) ||
    !VALID_HISTORICAL_STATION_IDS.has(stationId)
  ) {
    return {
      status: 400,
      headers: LOCAL_SERIES_NO_STORE_HEADERS,
      body: {
        error: "invalid_history_query",
        message: "eventId ou stationId inválido.",
      },
    };
  }

  const localDataDir = env.FLOODSIM_LOCAL_HYDRO_DATA_DIR;
  if (!isLocalHistoricalArchiveEnabled(env)) {
    return {
      status: 503,
      headers: LOCAL_SERIES_NO_STORE_HEADERS,
      body: {
        status: "unavailable",
        eventId,
        stationId,
        reasonCode: "blocked_local_data",
        crosswalkValidated: false,
        message:
          "Série local indisponível neste ambiente.",
      },
    };
  }

  if (!stationId.startsWith("RHN-") || !permitsHydro({
    provider: "ana", dataset: "historical", stationId: stationId.slice(4), variable: "stage",
  }, "research")) {
    return {
      status: 403,
      headers: LOCAL_SERIES_NO_STORE_HEADERS,
      body: unavailableResult(eventId, stationId, "blocked_authorization", "Consulta não autorizada para esta estação."),
    };
  }

  const result = await loadLocalHistoricalSeries({
    eventId,
    stationId,
    localDataDir,
    manifestPath: options?.manifestPath,
    browserProjection: true,
  });

  if (result.status === "ready") {
    return {
      status: 200,
      headers: LOCAL_SERIES_NO_STORE_HEADERS,
      body: result,
    };
  }

  const httpStatus =
    result.reasonCode === "invalid_timestamps_or_station"
      ? 400
      : result.reasonCode === "blocked_authorization"
        ? 403
        : 503;

  return {
    status: httpStatus,
    headers: LOCAL_SERIES_NO_STORE_HEADERS,
    body: result,
  };
}
