"use client";

import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { RioAgoraChart } from "@/components/monitoring/RioAgoraChart";
import {
  ANA_DISPLAY_ZONE,
  ANA_POLL_MS,
  ANA_SOURCE,
  ANA_STATION_ID,
  ANA_STATION_NAME,
  ANA_UNCONFIRMED_OFFSET,
  isAnaReading,
  type AnaReading,
} from "@/lib/hydro/anaContract";
import {
  OBSERVATION_STATE_LABELS,
  deriveObservationState,
  type ObservationState,
} from "@/lib/hydro/temporalContract";
import {
  computeRioAgoraWindowMetrics,
  filterRowsByRange,
  type RioAgoraRangeKey,
  type WindowDeltaMetric,
} from "@/lib/hydro/windowMetrics";

const day = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE,
  dateStyle: "short",
});
const hour = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE,
  timeStyle: "short",
  hourCycle: "h23",
});
const utcDay = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "UTC",
  dateStyle: "short",
});
const utcHour = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "UTC",
  timeStyle: "short",
  hourCycle: "h23",
});
const level = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const cmFmt = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
const signedDeltaM = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  signDisplay: "exceptZero",
});
const signedRate = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  signDisplay: "exceptZero",
});
const rainFmt = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

function UtcTime({ value }: { value: string | undefined }) {
  if (!value) return "—";
  const parsed = new Date(value);
  return (
    <time dateTime={value}>
      {utcDay.format(parsed)} às {utcHour.format(parsed)} UTC
    </time>
  );
}

function formatSourceClock(value: string): { dateLabel: string; hourLabel: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) return { dateLabel: value, hourLabel: value };
  return {
    dateLabel: `${match[3]}/${match[2]}/${match[1]}`,
    hourLabel: `${match[4]}:${match[5]}`,
  };
}

function ReadingTime({
  value,
  unconfirmed,
}: {
  value: string | undefined;
  unconfirmed: boolean;
}) {
  if (!value) return "—";
  if (unconfirmed) {
    const { dateLabel, hourLabel } = formatSourceClock(value);
    return (
      <time dateTime={value}>
        {dateLabel} às {hourLabel} (fonte)
      </time>
    );
  }
  const parsed = new Date(value);
  return (
    <time dateTime={value}>
      {day.format(parsed)} às {hour.format(parsed)}
    </time>
  );
}

function formatShortInstant(value: string, unconfirmed: boolean): string {
  if (unconfirmed) {
    const { dateLabel, hourLabel } = formatSourceClock(value);
    return `${dateLabel} ${hourLabel} (fonte)`;
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return value;
  return `${day.format(parsed)} ${hour.format(parsed)}`;
}

const TABLE_LABELS: Readonly<Record<RioAgoraRangeKey, string>> = {
  "6h": "Cotas das últimas 6 horas",
  "12h": "Cotas das últimas 12 horas",
  "24h": "Cotas das últimas 24 horas",
  "7d": "Cotas dos últimos 7 dias",
  "30d": "Cotas dos últimos 30 dias",
  custom: "Cotas do recorte personalizado",
};

function formatDeltaText(metric: WindowDeltaMetric): string {
  if (metric.deltaM === null || metric.deltaCm === null) {
    return "Indisponível";
  }
  return `${signedDeltaM.format(metric.deltaM)} m (${signedRate.format(metric.deltaCm)} cm)`;
}

export function AnaRiverCard({
  cardRef,
  id = "realtime-card",
  showMapContext = true,
}: {
  cardRef?: RefObject<HTMLElement | null>;
  id?: string;
  showMapContext?: boolean;
}) {
  const [reading, setReading] = useState<AnaReading | null>(null);
  const [archiveReading, setArchiveReading] = useState<AnaReading | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [selectedRange, setSelectedRange] = useState<RioAgoraRangeKey>("24h");
  const [customWindow, setCustomWindow] = useState<{
    from: string;
    to: string;
  } | null>(null);
  const [isLoadingRange, setIsLoadingRange] = useState(false);
  const [rangeError, setRangeError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10_000),
        ]);
        const response = await fetch(
          `/api/hydro/observations?provider=ana&station=${ANA_STATION_ID}`,
          {
            cache: "no-store",
            signal,
          },
        );
        if (response.status !== 200 && response.status !== 503) {
          throw new Error("Snapshot HTTP");
        }
        const result: unknown = await response.json();
        if (!isAnaReading(result)) throw new Error("Snapshot contract");
        if (!controller.signal.aborted) {
          setReading(result);
          setConnectionLost(false);
        }
      } catch {
        if (!controller.signal.aborted) {
          setReading(null);
          setConnectionLost(true);
        }
      } finally {
        if (!controller.signal.aborted) {
          timer = setTimeout(load, ANA_POLL_MS);
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  const fetchArchiveRange = useCallback(
    async (
      range: "7d" | "30d" | "custom",
      fromIso?: string,
      toIso?: string,
    ) => {
      setIsLoadingRange(true);
      setRangeError(null);
      try {
        const params = new URLSearchParams({
          provider: "ana",
          station: ANA_STATION_ID,
          range,
        });
        if (range === "custom" && fromIso && toIso) {
          params.set("from", fromIso);
          params.set("to", toIso);
        }
        const response = await fetch(
          `/api/hydro/observations?${params.toString()}`,
          {
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (response.status !== 200 && response.status !== 503) {
          throw new Error("Archive HTTP");
        }
        const result: unknown = await response.json();
        if (!isAnaReading(result) || !result.snapshot) {
          setArchiveReading(null);
          setRangeError(
            "Arquivo histórico indisponível ou sem leituras para o intervalo.",
          );
          return;
        }
        setArchiveReading(result);
      } catch {
        setArchiveReading(null);
        setRangeError("Não foi possível consultar a janela histórica local.");
      } finally {
        setIsLoadingRange(false);
      }
    },
    [],
  );

  const handleSelectRange = useCallback(
    (range: RioAgoraRangeKey, customFrom?: string, customTo?: string) => {
      setSelectedRange(range);
      setRangeError(null);
      setArchiveReading(null);
      if (range === "6h" || range === "12h" || range === "24h") {
        setCustomWindow(null);
        return;
      }
      if (range === "custom") {
        if (customFrom && customTo) {
          setCustomWindow({ from: customFrom, to: customTo });
          void fetchArchiveRange("custom", customFrom, customTo);
        } else if (customWindow) {
          void fetchArchiveRange("custom", customWindow.from, customWindow.to);
        }
        return;
      }
      setCustomWindow(null);
      void fetchArchiveRange(range);
    },
    [customWindow, fetchArchiveRange],
  );

  const isArchiveRange =
    selectedRange === "7d" ||
    selectedRange === "30d" ||
    selectedRange === "custom";

  const activeReading = isArchiveRange ? archiveReading : reading;

  const status =
    activeReading?.status ??
    (isArchiveRange
      ? isLoadingRange
        ? "loading"
        : "unavailable"
      : connectionLost
        ? "unavailable"
        : "loading");
  const snapshot = activeReading?.snapshot ?? null;
  const unconfirmedClock = snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET;

  const activeRows = useMemo(() => {
    if (!snapshot) return [];
    if (selectedRange === "6h" || selectedRange === "12h") {
      return filterRowsByRange(
        snapshot.rows,
        selectedRange,
        snapshot.retrievedAt,
        unconfirmedClock,
      );
    }
    return snapshot.rows;
  }, [snapshot, selectedRange, unconfirmedClock]);

  const metrics = useMemo(
    () =>
      computeRioAgoraWindowMetrics(snapshot, {
        readingRainfall: activeReading?.rainfall,
        rangeRows: activeRows,
      }),
    [snapshot, activeReading?.rainfall, activeRows],
  );

  const latest = snapshot?.rows.find((row) => row.stageM !== null && row.conflict !== true);
  const synthetic = activeReading?.classification === "synthetic";
  const labels = {
    loading: "Consultando…",
    fresh: unconfirmedClock ? "Consulta recente" : "Atualizado",
    stale: "Desatualizado",
    unavailable: "Indisponível",
  };

  const observationState: ObservationState | null =
    status === "loading"
      ? null
      : (activeReading?.observationState ??
        deriveObservationState({
          status,
          sourceOffset: snapshot?.sourceOffset,
          hasMeasurements: Boolean(latest),
          sourceReachable: snapshot !== null,
        }));

  const availableRanges =
    activeReading?.availableRanges ??
    reading?.availableRanges ??
    ["6h", "12h", "24h"];
  const tableLabel = TABLE_LABELS[selectedRange];
  const publishedAt =
    latest?.publishedAt ??
    snapshot?.publishedAt ??
    activeReading?.publishedAt ??
    null;

  const latestRawCm =
    latest?.stageM != null
      ? (latest.rawStageCm ?? Math.round(latest.stageM * 10000) / 100)
      : null;

  return (
    <article
      ref={cardRef}
      id={id}
      tabIndex={-1}
      className="card realtime"
      aria-labelledby={`${id}-title`}
      data-classification={synthetic ? "mock" : latest ? "observed" : undefined}
    >
      <div className="card-heading hydro-heading">
        <div>
          <strong id={`${id}-title`}>Rio Agora</strong>
          <div className="hydro-tag-row">
            {synthetic && (
              <span className="data-origin-badge">
                Demonstração com dados sintéticos
              </span>
            )}
            <span className={`hydro-status-pill ${status}`} role="status">
              <i aria-hidden="true" /> {labels[status]}
            </span>
            {observationState && (
              <span
                className="hydro-observation-state"
                data-observation-state={observationState}
              >
                {OBSERVATION_STATE_LABELS[observationState]}
              </span>
            )}
            {unconfirmedClock && snapshot && (
              <span
                className="hydro-timezone-pill"
                data-timezone-state="unconfirmed_timezone"
              >
                Fuso horário não confirmado
              </span>
            )}
          </div>
        </div>
      </div>

      <h2 className="hydro-station-title">{ANA_STATION_NAME}</h2>
      <p className="hydro-station-meta">
        {synthetic ? `Formato ${ANA_SOURCE}` : ANA_SOURCE} · Estação{" "}
        {ANA_STATION_ID} ·{" "}
        {unconfirmedClock
          ? "Relógio da fonte (fuso não confirmado)"
          : `Horário de Brasília (${ANA_DISPLAY_ZONE})`}
      </p>

      <div className="river-grid">
        <div>
          <span>Última cota válida</span>
          <strong>
            {latest?.stageM != null ? `${level.format(latest.stageM)} m` : "—"}
          </strong>
          {latestRawCm !== null && (
            <small className="hydro-conversion-sub">
              {cmFmt.format(latestRawCm)} cm originais (÷ 100)
            </small>
          )}
        </div>
        <div>
          <span>Horário da medição</span>
          <strong>
            <ReadingTime
              value={latest?.measuredAt}
              unconfirmed={unconfirmedClock}
            />
          </strong>
          {(latest?.updatedAt || publishedAt) && (
            <small className="hydro-cell-sub">
              {latest?.updatedAt
                ? `Atualiz. fonte: ${formatShortInstant(latest.updatedAt, unconfirmedClock)}`
                : ""}
              {latest?.updatedAt && publishedAt ? " · " : ""}
              {publishedAt
                ? `Public.: ${formatShortInstant(publishedAt, unconfirmedClock)}`
                : ""}
            </small>
          )}
        </div>
        <div>
          <span>
            {synthetic ? "Horário da geração" : "Última consulta à fonte (UTC)"}
          </span>
          <strong>
            <UtcTime value={snapshot?.retrievedAt} />
          </strong>
          {!publishedAt && snapshot && (
            <small className="hydro-cell-sub">
              Publicação separada: não informada pela fonte
            </small>
          )}
        </div>
      </div>

      {status === "stale" && (
        <p className="hydro-condition-alert stale">
          {unconfirmedClock
            ? "A consulta está atrasada."
            : "A medição ou a consulta está atrasada."}
        </p>
      )}
      {status === "unavailable" && !isArchiveRange && (
        <p className="hydro-condition-alert unavailable">
          Sem leitura recente disponível.
        </p>
      )}

      {isArchiveRange && !snapshot && !isLoadingRange && (
        <div className="hydro-condition-alert unavailable">
          <p style={{ margin: 0 }}>
            {rangeError ??
              (selectedRange === "custom" && !customWindow
                ? "Informe o intervalo UTC para consultar o arquivo histórico."
                : "Janela histórica indisponível para o intervalo selecionado.")}
          </p>
          <button
            type="button"
            className="rio-agora-zoom-btn"
            style={{ marginTop: "8px" }}
            onClick={() => handleSelectRange("24h")}
          >
            Voltar para 24h
          </button>
        </div>
      )}

      {((snapshot && status !== "unavailable") || isArchiveRange) && (
        <>
          {snapshot && status !== "unavailable" && (
            <div
              className="rio-agora-metrics-grid"
              aria-label="Indicadores verificáveis da janela"
            >
              <div className="rio-agora-metric-box">
                <span>Variação 1 h</span>
                <strong>{formatDeltaText(metrics.deltas["1h"])}</strong>
              </div>
              <div className="rio-agora-metric-box">
                <span>Variação 3 h</span>
                <strong>{formatDeltaText(metrics.deltas["3h"])}</strong>
              </div>
              <div className="rio-agora-metric-box">
                <span>Variação 6 h</span>
                <strong>{formatDeltaText(metrics.deltas["6h"])}</strong>
              </div>
              <div className="rio-agora-metric-box">
                <span>
                  Máxima / Mínima (
                  {selectedRange === "custom" ? "recorte" : selectedRange})
                </span>
                <strong>
                  {metrics.max && metrics.min
                    ? `${level.format(metrics.max.stageM)} m / ${level.format(metrics.min.stageM)} m`
                    : "—"}
                </strong>
              </div>
              <div className="rio-agora-metric-box">
                <span>Tendência observada (Δt exato)</span>
                <strong>
                  {metrics.trend.rateCmPerHour !== null
                    ? `${signedRate.format(metrics.trend.rateCmPerHour)} cm/h`
                    : "Indisponível"}
                </strong>
              </div>
              <div className="rio-agora-metric-box">
                <span>Chuva recente</span>
                <strong>
                  {metrics.rainfall.available && metrics.rainfall.rainMm !== null
                    ? `${rainFmt.format(metrics.rainfall.rainMm)} mm (${metrics.rainfall.windowMinutes} min)`
                    : metrics.rainfall.reasonLabel}
                </strong>
              </div>
            </div>
          )}

          <RioAgoraChart
            rows={activeRows}
            stationId={snapshot?.stationId ?? ANA_STATION_ID}
            source={ANA_SOURCE}
            unconfirmedClock={unconfirmedClock}
            cadenceMs={snapshot?.cadenceMs}
            conflicts={snapshot?.conflicts}
            selectedRange={selectedRange}
            availableRanges={availableRanges}
            onSelectRange={handleSelectRange}
            isLoadingRange={isLoadingRange}
            rangeError={isArchiveRange && !snapshot ? null : rangeError}
          />
        </>
      )}

      {snapshot && activeRows.length > 0 && (
        <div
          className="ana-stage-table"
          role="region"
          aria-label={tableLabel}
          tabIndex={0}
        >
          <table>
            <caption>{tableLabel}</caption>
            <thead>
              <tr>
                <th scope="col">Data</th>
                <th scope="col">Hora</th>
                <th scope="col">Nível (m)</th>
              </tr>
            </thead>
            <tbody>
              {activeRows.map(({ measuredAt, stageM, conflict }) => {
                if (unconfirmedClock) {
                  const { dateLabel, hourLabel } = formatSourceClock(measuredAt);
                  return (
                    <tr key={measuredAt}>
                      <td>{dateLabel}</td>
                      <td>
                        <time dateTime={measuredAt}>{hourLabel}</time>
                      </td>
                      <td>
                        {stageM === null
                          ? conflict
                            ? "Sem cota válida (conflito)"
                            : "Sem cota válida"
                          : level.format(stageM)}
                      </td>
                    </tr>
                  );
                }
                const date = new Date(measuredAt);
                return (
                  <tr key={measuredAt}>
                    <td>{day.format(date)}</td>
                    <td>
                      <time dateTime={measuredAt}>{hour.format(date)}</time>
                    </td>
                    <td>
                      {stageM === null
                        ? conflict
                          ? "Sem cota válida (conflito)"
                          : "Sem cota válida"
                        : level.format(stageM)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <small>
        {synthetic ? "Horários de medição simulados. " : ""}
        {unconfirmedClock &&
          "Com o fuso da fonte ainda em confirmação, a idade da medição é desconhecida. "}
        O painel consulta a série a cada 5 minutos.
        {showMapContext && " O mapa SGB mantém sua seleção independente."}
      </small>
    </article>
  );
}
