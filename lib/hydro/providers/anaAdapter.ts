import { ANA_DISPLAY_ZONE, ANA_MAX_BYTES, ANA_STATION_ID } from "../anaContract.ts";

const ANA_ENDPOINT = "https://www.ana.gov.br/hidrowebservice/EstacoesTelemetricas";
const TIMEOUT_MS = 10_000;
const TOKEN_REUSE_MS = 55 * 60_000;
const saoPauloDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: ANA_DISPLAY_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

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

export function createAnaAdapter(options: {
  identifier: string;
  password: string;
  fetcher?: typeof fetch;
  now?: () => number;
  sessionStore?: AnaSessionStore;
}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const sessionStore = options.sessionStore ?? createMemorySessionStore();

  async function getJson(url: string, headers: HeadersInit, signal: AbortSignal): Promise<unknown> {
    const response = await fetcher(url, { headers, signal, cache: "no-store", redirect: "error" });
    if (!response.ok || !response.body) {
      if (response.status === 401) await sessionStore.clear().catch(() => undefined);
      await response.body?.cancel();
      throw new Error("ANA request unsuccessful");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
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
      return JSON.parse(body + decoder.decode());
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  return async () => {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let session = await sessionStore.load();
    if (!session || session.expiresAt <= now()) {
      await sessionStore.ensureWritable?.();
      const expiresAt = now() + TOKEN_REUSE_MS;
      const auth = await getJson(`${ANA_ENDPOINT}/OAUth/v1`, {
        Identificador: options.identifier,
        Senha: options.password,
      }, signal) as { status?: unknown; code?: unknown; items?: { tokenautenticacao?: unknown } } | null;
      const token = auth?.items?.tokenautenticacao;
      if (auth?.code !== 200 || typeof token !== "string" || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
        throw new Error("ANA authentication contract invalid");
      }
      session = { token, expiresAt };
      await sessionStore.save(session);
    }
    const searchDate = saoPauloDate.format(new Date(now()));
    const query = new URLSearchParams({
      "Código da Estação": ANA_STATION_ID,
      "Tipo Filtro Data": "DATA_LEITURA",
      "Data de Busca (yyyy-MM-dd)": searchDate,
      "Range Intervalo de busca": "HORA_24",
    });
    return getJson(`${ANA_ENDPOINT}/HidroinfoanaSerieTelemetricaAdotada/v1?${query}`, {
      Authorization: `Bearer ${session.token}`,
    }, signal);
  };
}