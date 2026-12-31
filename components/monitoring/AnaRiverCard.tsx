"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { DIRECTION_LABELS } from "@/lib/hydro/monitoringState";
import { computeLiveMetrics } from "@/lib/hydro/liveMetrics";
import type { HydroMonitoringState } from "@/lib/hydro/useHydroMonitoring";
import styles from "./RioAgora.module.css";
import { RioAgoraChart } from "@/components/monitoring/RioAgoraChart";
import {
  ANA_DISPLAY_ZONE,
  ANA_ATTRIBUTION,
  ANA_SOURCE,
  ANA_STATION_ID,
  ANA_STATION_NAME,
  ANA_UNCONFIRMED_OFFSET,
  isSyntheticArchiveReading,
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
  maximumFractionDigits: 4,
  signDisplay: "exceptZero",
});
const signedDeltaCm = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 1,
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

function formatDeltaText(metric: Pick<WindowDeltaMetric, 'deltaCm' | 'deltaM'>): string {
  if (metric.deltaM === null || metric.deltaCm === null) {
    return "Indisponível";
  }
  return `${signedDeltaM.format(metric.deltaM)} m (${signedDeltaCm.format(metric.deltaCm)} cm)`;
}

const variationLabels = {
  "15m": "15 min", "1h": "1 h", "3h": "3 h", "6h": "6 h", "12h": "12 h", "24h": "24 h",
} as const;
const variationsByRange = {
  "6h": ["15m", "1h", "3h", "6h"],
  "12h": ["15m", "1h", "3h", "6h", "12h"],
  "24h": ["15m", "1h", "3h", "6h", "12h", "24h"],
} as const;
const archivedVariations = ["1h", "3h", "6h"] as const;

export function AnaRiverCard({
  cardRef,
  monitoring,
  id = "realtime-card",
  showMapContext = true,
}: {
  monitoring: HydroMonitoringState;
  cardRef?: RefObject<HTMLElement | null>;
  id?: string;
  showMapContext?: boolean;
}) {
  const { reading, problem, ageMinutes } = monitoring;
  const rangeRequest = useRef<AbortController | null>(null);
  const [archiveReading, setArchiveReading] = useState<AnaReading | null>(null);
  const [selectedRange, setSelectedRange] = useState<RioAgoraRangeKey>("24h");
  const [customWindow, setCustomWindow] = useState<{
    from: string;
    to: string;
  } | null>(null);
  const [isLoadingRange, setIsLoadingRange] = useState(false);
  const [rangeError, setRangeError] = useState<string | null>(null);

  useEffect(() => {
    if (!reading?.classification) {
      setArchiveReading(null);
      setSelectedRange("24h");
      setRangeError(null);
      setCustomWindow(null);
      setIsLoadingRange(false);
    }
    return () => rangeRequest.current?.abort();
  }, [reading?.classification]);

  const fetchArchiveRange = useCallback(
    async (
      range: "7d" | "30d" | "custom",
      fromIso?: string,
      toIso?: string,
    ) => {
      const request = new AbortController();
      rangeRequest.current = request;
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
            redirect: "error",
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
          },
        );
        if (response.status !== 200 && response.status !== 503) {
          throw new Error("Archive HTTP");
        }
        const result: unknown = await response.json();
        if (request.signal.aborted) return;
        if (response.status !== 200 ||
            !isSyntheticArchiveReading(result, range, Date.now(), fromIso, toIso) ||
            result.classification !== reading?.classification) {
          setArchiveReading(null);
          setRangeError(
            "Arquivo histórico indisponível ou sem leituras para o intervalo.",
          );
          return;
        }
        setArchiveReading(result);
      } catch {
        if (request.signal.aborted) return;
        setArchiveReading(null);
        setRangeError("Não foi possível consultar a janela histórica local.");
      } finally {
        if (!request.signal.aborted) setIsLoadingRange(false);
      }
    },
    [reading?.classification],
  );

  const handleSelectRange = useCallback(
    (range: RioAgoraRangeKey, customFrom?: string, customTo?: string) => {
      rangeRequest.current?.abort();
      setIsLoadingRange(false);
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

  const activeReading = isArchiveRange
    ? (archiveReading?.classification === reading?.classification &&
        reading?.availableRanges?.includes(selectedRange) ? archiveReading : null)
    : reading;

  const status =
    activeReading?.status ??
    (isArchiveRange
      ? isLoadingRange
        ? "loading"
        : "unavailable"
      : problem
        ? "unavailable"
        : "loading");
  const snapshot = activeReading?.snapshot ?? null;
  const unconfirmedClock = snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET;

  const activeRows = useMemo(() => {
    if (!snapshot) return [];
    if (selectedRange === "6h" || selectedRange === "12h" || selectedRange === "24h") {
      return filterRowsByRange(
        snapshot.rows,
        selectedRange,
        snapshot.retrievedAt,
        unconfirmedClock,
      );
    }
    return snapshot.rows;
  }, [snapshot, selectedRange, unconfirmedClock]);

  const live = useMemo(() =>
    computeLiveMetrics(isArchiveRange ? null : snapshot,
      selectedRange === "6h" ? 6 : selectedRange === "12h" ? 12 : 24),
    [isArchiveRange, snapshot, selectedRange]);
  const measurementStepMs = live.cadenceMinutes === null ? undefined : live.cadenceMinutes * 60_000;
  const variations = isArchiveRange ? archivedVariations : variationsByRange[selectedRange];
  const metrics = useMemo(
    () =>
      computeRioAgoraWindowMetrics(snapshot, {
        readingRainfall: activeReading?.rainfall,
        rangeRows: activeRows,
        measurementStepMs,
      }),
    [snapshot, activeReading?.rainfall, activeRows, measurementStepMs],
  );

  const stuck = !isArchiveRange && live.flags.includes("possible_stuck_signal");
  const partial = metrics.gapCount > 0 || metrics.conflictCount > 0 || live.flags.includes("gap");
  const latest = activeRows.find((row) => row.stageM !== null && row.conflict !== true);
  const synthetic = activeReading?.classification === "synthetic";
  const labels = {
    loading: "Consultando…",
    fresh: !latest ? "Sem medições" : unconfirmedClock ? "Consulta recente" : "Atualizado",
    stale: "Desatualizado",
    unavailable: problem === "disabled" ? "Acesso desativado" : "Indisponível",
  };

  const observationState: ObservationState | null =
    status === "loading"
      ? null
      : problem === "invalid" ? "invalid_data"
      : problem === "empty" || (snapshot && !latest) ? "no_measurements"
      : (activeReading?.observationState ??
        deriveObservationState({
          status,
          sourceOffset: snapshot?.sourceOffset,
          hasMeasurements: Boolean(latest),
          sourceReachable: snapshot !== null,
        }));

  const availableRanges =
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
      ? latest.rawStageCm ?? null
      : null;

  return (
    <article
      ref={cardRef}
      id={id}
      tabIndex={-1}
      className={`card realtime ${styles.panel}`}
      aria-labelledby={`${id}-title`}
      data-origin={activeReading?.classification}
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
              <i aria-hidden="true" /> {isArchiveRange && snapshot ? "Arquivo histórico" : labels[status]}
            </span>
            {observationState && !isArchiveRange && (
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

      {problem && snapshot && !isArchiveRange && (
        <p className="hydro-condition-alert stale">
          Falha ao atualizar. Última cópia válida, desatualizada.
        </p>
      )}
      <div className="river-grid">
        <div>
          <span>{isArchiveRange ? "Última cota da janela" : "Última cota válida"}</span>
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
          {latest && !isArchiveRange && ageMinutes !== null && (
            <small className="hydro-cell-sub">Há {ageMinutes} min</small>
          )}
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

      {status === "stale" && !problem && !isArchiveRange && (
        <p className="hydro-condition-alert stale">
          {unconfirmedClock
            ? "A consulta está atrasada."
            : "A medição ou a consulta está atrasada."}
        </p>
      )}
      {status === "unavailable" && !isArchiveRange && (
        <p className="hydro-condition-alert unavailable">
          {problem === "disabled" ? "A exibição desta estação está desativada."
            : problem === "invalid" ? "O aplicativo recebeu uma resposta inválida."
            : problem === "empty" ? "Sem dados para o período."
            : "Sem leitura recente disponível."}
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
              {!isArchiveRange && (
                <>
                  <div className="rio-agora-metric-box">
                    <span>Tendência retrospectiva · 1 h</span>
                    <strong>
                      {DIRECTION_LABELS[live.direction]}
                      {live.rateCmPerHour !== null && ` · ${signedRate.format(live.rateCmPerHour)} cm/h`}
                    </strong>
                  </div>
                  <div className="rio-agora-metric-box">
                    <span>Cobertura da janela · {selectedRange}</span>
                    <strong>{live.coveragePercent === null || live.expected === null
                      ? unconfirmedClock ? "Fuso desconhecido" : "Frequência não confirmada"
                      : `${cmFmt.format(live.coveragePercent)}% · ${live.valid} de ${live.expected}`}</strong>
                  </div>
                </>
              )}
              <div className="rio-agora-metric-box">
                <span>Máxima / Mínima ({selectedRange === "custom" ? "recorte" : selectedRange})</span>
                <strong>
                  {metrics.max && metrics.min
                    ? `${level.format(metrics.max.stageM)} m / ${level.format(metrics.min.stageM)} m`
                    : "Indisponível"}
                </strong>
              </div>
              <div className={styles.quality} data-partial={partial || stuck} data-testid="monitoring-quality">
                <strong>Qualidade</strong>
                {metrics.validCount} leituras · {metrics.gapCount} {metrics.gapCount === 1 ? "lacuna" : "lacunas"} ·{" "}
                {metrics.conflictCount} {metrics.conflictCount === 1 ? "conflito" : "conflitos"}
                {stuck && <b>Sinal constante nas últimas nove amostras. Confira o sensor.</b>}
                {!stuck && partial && <span>Há falhas na série.</span>}
              </div>
              {variations.map(key => {
                const cm = live.deltasCm[key];
                const delta = isArchiveRange && (key === "1h" || key === "3h" || key === "6h")
                  ? metrics.deltas[key] : { deltaCm: cm, deltaM: cm === null ? null : cm / 100 };
                return (
                  <div key={key} data-variation={key} className="rio-agora-metric-box">
                    <span>Variação {variationLabels[key]}</span>
                    <strong>{formatDeltaText(delta)}</strong>
                  </div>
                );
              })}
              <div className={styles.secondary}>
                <span>Taxa entre as duas últimas leituras · <strong>
                  {metrics.trend.rateCmPerHour !== null && !unconfirmedClock
                    ? `${signedRate.format(metrics.trend.rateCmPerHour)} cm/h`
                    : "Indisponível"}
                </strong></span>
                <span>Chuva {metrics.rainfall.windowMinutes === 1440 ? "24 h" : "recente"} ·{" "}
                  {metrics.rainfall.available && metrics.rainfall.rainMm !== null
                    ? `${rainFmt.format(metrics.rainfall.rainMm)} mm (${metrics.rainfall.windowMinutes} min)`
                    : metrics.rainfall.reasonLabel}
                </span>
                <span>Vazão · Sem série verificada</span>
              </div>
            </div>
          )}
          {snapshot && status !== "unavailable" && (
            <details className={styles.explain}>
              <summary>Qualidade e método de cálculo</summary>
              <p>
                {isArchiveRange
                  ? "A variação compara pares com tolerância de até 7,5 min."
                  : "A variação parte da última leitura válida e requer um par no intervalo exato. A referência pode anteceder o início do gráfico. A tendência descreve a última hora completa com pelo menos três amostras regulares. O projeto usa variação absoluta inferior a 1 cm/h para indicar estabilidade."}
                {" "}A taxa entre leituras usa o tempo decorrido
                {metrics.trend.deltaMinutes !== null && ` (${cmFmt.format(metrics.trend.deltaMinutes)} min)`}.
                Os indicadores descrevem o passado e não preveem a evolução do rio.
              </p>
              {selectedRange === "24h" && live.deltasCm["24h"] === null && (
                <p>A janela disponível não contém duas leituras válidas separadas por exatamente 24 horas.</p>
              )}
              {!isArchiveRange && live.meanM !== null && (
                <p>
                  Média amostral de {level.format(live.meanM)} m
                  {live.medianM !== null && ` · Mediana de ${level.format(live.medianM)} m`}
                  {live.amplitudeM !== null && ` · Amplitude de ${level.format(live.amplitudeM)} m`}.
                </p>
              )}
              {!isArchiveRange && (
                <p>
                  {live.cadenceMinutes !== null && `Passo ${synthetic ? "sintético" : "inferido"} de ${live.cadenceMinutes} min. `}
                  {live.received} registros recebidos · {live.duplicates} duplicados · {live.revisions} revisões.
                  {live.flags.includes("out_of_order") && " A origem enviou registros fora de ordem."}
                  {" "}Método {live.version}.
                </p>
              )}
              <p>Sem série temporal verificada de chuva ou vazão para este gráfico.</p>
            </details>
          )}

          <RioAgoraChart
            rows={activeRows}
            synthetic={synthetic}
            peak={metrics.max}
            stationId={snapshot?.stationId ?? ANA_STATION_ID}
            source={ANA_SOURCE}
            unconfirmedClock={unconfirmedClock}
            cadenceMs={measurementStepMs}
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
                        {stageM === null || conflict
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
                      {stageM === null || conflict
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
        {ANA_ATTRIBUTION} · {ANA_STATION_NAME} ({ANA_STATION_ID}).
        {" "}Régua própria. O painel verifica a cópia interna a cada 5 minutos
        quando visível e aumenta o intervalo após falhas.
        {showMapContext && " O mapa SGB mantém sua seleção independente."}
      </small>
    </article>
  );
}
