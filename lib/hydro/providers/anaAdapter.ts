import {
  ANA_DISPLAY_ZONE,
  ANA_MAX_BYTES,
  ANA_STATION_ID,
  type AnaEndpointKind,
} from "../anaContract.ts";

const ANA_ENDPOINT = "https://www.ana.gov.br/hidrowebservice/EstacoesTelemetricas";
const ANA_ORIGIN = "https://www.ana.gov.br";
const TIMEOUT_MS = 10_000;
const REQUEST_DEADLINE_MS = 15_000;
const TOKEN_REUSE_MS = 55 * 60_000;
const MAX_RETRIES_CAP = 2;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 4_000;
const DEFAULT_RETRY_AFTER_CAP_MS = 5_000;

const VALID_RANGES = new Set<AnaRangeKey>(["HORA_24", "DIAS_7", "DIAS_30"]);
const VALID_ENDPOINT_KINDS = new Set<AnaEndpointKind>(["adotada", "detalhada"]);

const saoPauloDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: ANA_DISPLAY_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export type AnaRangeKey = "HORA_24" | "DIAS_7" | "DIAS_30";

export interface AnaSession {
  token: string;
  expiresAt: number;
}

export interface AnaSessionStore {
  load(): Promise<AnaSession | null>;
  ensureWritable?(): Promise<void>;
  save(session: AnaSession): Promise<void>;
  clear(): Promise<void>;
}

export interface AnaAdapterCallOptions {
  stationId?: string;
  endpointKind?: AnaEndpointKind;
  searchDate?: string;
  range?: AnaRangeKey;
}

export interface AnaAdapterMetadata {
  endpointKind: AnaEndpointKind;
  stationId: string;
  searchDate: string;
  range: AnaRangeKey;
  retrievedAt: string;
}

export interface AnaAdapterResult {
  payload: unknown;
  metadata: AnaAdapterMetadata;
}

export interface AnaAdapterOptions {
  identifier: string;
  password: string;
  fetcher?: typeof fetch;
  now?: () => number;
  sessionStore?: AnaSessionStore;
  stationId?: string;
  endpointKind?: AnaEndpointKind;
  searchDate?: string;
  range?: AnaRangeKey;
  reauthOn401?: boolean;
  maxRetries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  retryAfterCapMs?: number;
  timeoutMs?: number;
  requestDeadlineMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  beforeDataAttempt?: () => Promise<void>;
  onAuthenticationAttempt?: () => void;
}

export type AnaAdapterFn = ((
  callOptions?: AnaAdapterCallOptions,
) => Promise<unknown>) & {
  fetchWithMetadata(callOptions?: AnaAdapterCallOptions): Promise<AnaAdapterResult>;
};

export class AnaHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AnaHttpError";
    this.status = status;
  }
}

export function redactAnaSecrets(
  input: string,
  extraSecrets: readonly (string | undefined | null)[] = [],
): string {
  let output = input;
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length > 0) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  output = output
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /(Identificador|Senha|Authorization|tokenautenticacao)\s*[:=]\s*["']?[^"'\s,;}\]]+["']?/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /"(Identificador|Senha|Authorization|tokenautenticacao)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    )
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[REDACTED_CPF]");
  return output;
}

function isValidCalendarDate(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function validateStationId(stationId: string): string {
  const trimmed = stationId.trim();
  if (!/^\d{5,12}$/.test(trimmed)) {
    throw new Error("ANA stationId invalid");
  }
  return trimmed;
}

function validateEndpointKind(kind: AnaEndpointKind): AnaEndpointKind {
  if (!VALID_ENDPOINT_KINDS.has(kind)) {
    throw new Error("ANA endpointKind invalid");
  }
  return kind;
}

function validateRange(range: AnaRangeKey): AnaRangeKey {
  if (!VALID_RANGES.has(range)) {
    throw new Error("ANA range invalid");
  }
  return range;
}

function assertAllowedAnaUrl(urlString: string): URL {
  const parsed = new URL(urlString);
  if (parsed.protocol !== "https:" || parsed.origin !== ANA_ORIGIN) {
    throw new Error("ANA target URL not allowed");
  }
  return parsed;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number,
): number {
  if (!headerValue) return 0;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Math.ceil(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - nowMs;
    return Math.max(0, delta);
  }
  return 0;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError";
}

function createMemorySessionStore(): AnaSessionStore {
  let session: AnaSession | null = null;
  return {
    async load() {
      return session;
    },
    async save(next) {
      session = next;
    },
    async clear() {
      session = null;
    },
  };
}

export function createAnaAdapter(options: AnaAdapterOptions): AnaAdapterFn {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const sessionStore = options.sessionStore ?? createMemorySessionStore();
  const defaultStationId = validateStationId(options.stationId ?? ANA_STATION_ID);
  const defaultEndpointKind = validateEndpointKind(options.endpointKind ?? "adotada");
  const defaultRange = validateRange(options.range ?? "HORA_24");
  if (options.searchDate !== undefined && !isValidCalendarDate(options.searchDate)) {
    throw new Error("ANA searchDate invalid");
  }
  const defaultSearchDate = options.searchDate;
  const reauthOn401 = options.reauthOn401 ?? false;
  const maxRetries = Math.min(
    MAX_RETRIES_CAP,
    Math.max(0, options.maxRetries ?? MAX_RETRIES_CAP),
  );
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  const retryMaxMs = Math.max(retryBaseMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
  const retryAfterCapMs = Math.max(
    0,
    options.retryAfterCapMs ?? DEFAULT_RETRY_AFTER_CAP_MS,
  );
  const timeoutMs = Math.max(100, options.timeoutMs ?? TIMEOUT_MS);
  const requestDeadlineMs = Math.min(
    REQUEST_DEADLINE_MS,
    Math.max(timeoutMs, options.requestDeadlineMs ?? REQUEST_DEADLINE_MS),
  );
  const sleepFn = options.sleep ?? defaultSleep;
  const randomFn = options.random ?? Math.random;

  let authInFlight: Promise<AnaSession> | null = null;
  let lastKnownToken: string | null = null;

  function sanitizeError(err: unknown): Error {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const redacted = redactAnaSecrets(rawMsg, [
      options.identifier,
      options.password,
      lastKnownToken,
    ]);
    if (err instanceof AnaHttpError) {
      return new AnaHttpError(redacted, err.status);
    }
    if (err instanceof Error) {
      if (isTimeoutOrAbortError(err)) {
        return err;
      }
      const wrapped = new Error(redacted);
      wrapped.name = err.name;
      return wrapped;
    }
    return new Error(redacted);
  }

  async function readLimitedJson(response: Response): Promise<unknown> {
    if (!response.body) {
      throw new Error("ANA response empty");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ANA_MAX_BYTES) throw new Error("ANA response too large");
        body += decoder.decode(value, { stream: true });
      }
      try {
        return JSON.parse(body + decoder.decode());
      } catch {
        throw new Error("ANA JSON invalid");
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async function fetchJsonWithRetry(
    url: string,
    headers: HeadersInit,
    signal: AbortSignal,
    deadlineMs: number,
    isAuthRequest: boolean,
    overall: AbortSignal = signal,
  ): Promise<unknown> {
    assertAllowedAnaUrl(url);

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
      }

      const expDelay = Math.min(retryMaxMs, retryBaseMs * 2 ** attempt);
      const jitter = Math.round(expDelay * 0.5 * Math.min(1, Math.max(0, randomFn())));
      const backoffMs = Math.min(retryMaxMs, expDelay + jitter);
      if (isAuthRequest) options.onAuthenticationAttempt?.();
      else await options.beforeDataAttempt?.();
      signal.throwIfAborted();
      if (now() >= deadlineMs) throw new DOMException("ANA deadline", "TimeoutError");
      let response: Response;
      try {
        response = await fetcher(url, {
          headers,
          signal,
          cache: "no-store",
          redirect: "error",
        });
        if (response.ok) return await readLimitedJson(response);
      } catch (error) {
        if (!isAuthRequest && error instanceof Error && error.name === "TimeoutError" && !overall.aborted &&
            attempt < maxRetries && backoffMs < deadlineMs - now()) {
          signal = overall;
          await sleepFn(backoffMs, signal);
          continue;
        }
        throw error;
      }

      const status = response.status;
      const retryAfterHeader = response.headers?.get?.("retry-after") ?? null;
      await response.body?.cancel().catch(() => undefined);

      if (status === 401) {
        await sessionStore.clear().catch(() => undefined);
        throw new AnaHttpError(
          isAuthRequest
            ? "ANA unauthorized (HTTP 401)"
            : "ANA request unsuccessful (HTTP 401)",
          401,
        );
      }

      if (status === 403) {
        throw new AnaHttpError("ANA forbidden (HTTP 403)", 403);
      }

      if (isRetryableStatus(status) && attempt < maxRetries) {
        // Never shorten a provider cooldown. Leave the cycle when it cannot fit.
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader, now());
        const waitMs = Math.max(backoffMs, retryAfterMs);
        const remainingBudget = deadlineMs - now();
        if (retryAfterMs <= retryAfterCapMs && waitMs < remainingBudget && !signal.aborted) {
          await sleepFn(waitMs, signal);
          continue;
        }
      }

      throw new AnaHttpError(`ANA upstream HTTP ${status}: ANA request unsuccessful`, status);
    }

    throw new Error("ANA request unsuccessful");
  }

  async function ensureSession(
    signal: AbortSignal,
    deadlineMs: number,
    forceRefresh = false,
  ): Promise<AnaSession> {
    if (!forceRefresh) {
      const existing = await sessionStore.load();
      if (existing && existing.expiresAt > now()) {
        lastKnownToken = existing.token;
        return existing;
      }
    }

    if (!authInFlight) {
      authInFlight = (async () => {
        await sessionStore.ensureWritable?.();
        const expiresAt = now() + TOKEN_REUSE_MS;
        const auth = (await fetchJsonWithRetry(
          `${ANA_ENDPOINT}/OAUth/v1`,
          {
            Identificador: options.identifier,
            Senha: options.password,
          },
          signal,
          deadlineMs,
          true,
        )) as { status?: unknown; code?: unknown; items?: { tokenautenticacao?: unknown } } | null;

        const token = auth?.items?.tokenautenticacao;
        if (
          auth?.code !== 200 ||
          typeof token !== "string" ||
          !/^[A-Za-z0-9._~+/=-]+$/.test(token)
        ) {
          throw new Error("ANA authentication contract invalid");
        }
        lastKnownToken = token;
        const session: AnaSession = { token, expiresAt };
        await sessionStore.save(session);
        return session;
      })().finally(() => {
        authInFlight = null;
      });
    }

    return authInFlight;
  }

  async function fetchWithMetadata(
    callOptions: AnaAdapterCallOptions = {},
  ): Promise<AnaAdapterResult> {
    try {
      const stationId = validateStationId(callOptions.stationId ?? defaultStationId);
      const endpointKind = validateEndpointKind(
        callOptions.endpointKind ?? defaultEndpointKind,
      );
      const range = validateRange(callOptions.range ?? defaultRange);
      const searchDateInput = callOptions.searchDate ?? defaultSearchDate;
      if (searchDateInput !== undefined && !isValidCalendarDate(searchDateInput)) {
        throw new Error("ANA searchDate invalid");
      }
      const searchDate = searchDateInput ?? saoPauloDate.format(new Date(now()));

      // Authentication and data share one initial timer. A timed-out data read
      // may use only the remaining global deadline for a budgeted retry.
      const overall = AbortSignal.timeout(requestDeadlineMs);
      const signal = AbortSignal.any([overall, AbortSignal.timeout(timeoutMs)]);
      const deadlineMs = now() + requestDeadlineMs;

      const endpointPath =
        endpointKind === "detalhada"
          ? "HidroinfoanaSerieTelemetricaDetalhada"
          : "HidroinfoanaSerieTelemetricaAdotada";
      const query = new URLSearchParams({
        "Código da Estação": stationId,
        "Tipo Filtro Data": "DATA_LEITURA",
        "Data de Busca (yyyy-MM-dd)": searchDate,
        "Range Intervalo de busca": range,
      });
      const seriesUrl = `${ANA_ENDPOINT}/${endpointPath}/v1?${query}`;

      let session = await ensureSession(signal, deadlineMs, false);
      try {
        const payload = await fetchJsonWithRetry(
          seriesUrl,
          { Authorization: `Bearer ${session.token}` },
          signal,
          deadlineMs,
          false,
          overall,
        );
        return {
          payload,
          metadata: {
            endpointKind,
            stationId,
            searchDate,
            range,
            retrievedAt: new Date(now()).toISOString(),
          },
        };
      } catch (error) {
        if (
          reauthOn401 &&
          error instanceof AnaHttpError &&
          error.status === 401 &&
          !signal.aborted
        ) {
          session = await ensureSession(signal, deadlineMs, true);
          try {
            const payload = await fetchJsonWithRetry(
              seriesUrl,
              { Authorization: `Bearer ${session.token}` },
              signal,
              deadlineMs,
              false,
              overall,
            );
            return {
              payload,
              metadata: {
                endpointKind,
                stationId,
                searchDate,
                range,
                retrievedAt: new Date(now()).toISOString(),
              },
            };
          } catch (retryError) {
            if (retryError instanceof AnaHttpError && retryError.status === 401) {
              throw new AnaHttpError(
                "ANA unauthorized (HTTP 401): ANA request unsuccessful",
                401,
              );
            }
            throw retryError;
          }
        }
        throw error;
      }
    } catch (error) {
      throw sanitizeError(error);
    }
  }

  const adapter = (async (callOptions?: AnaAdapterCallOptions): Promise<unknown> => {
    const result = await fetchWithMetadata(callOptions);
    return result.payload;
  }) as AnaAdapterFn;

  adapter.fetchWithMetadata = fetchWithMetadata;
  return adapter;
}
