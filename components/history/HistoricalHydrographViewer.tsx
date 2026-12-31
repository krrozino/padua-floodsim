"use client";

import { useEffect, useId, useMemo, useState } from "react";
import {
  exportHydrographSeries,
  type ExportFormat,
  type ExportProvenanceInput,
} from "@/lib/history/exportFormats";
import {
  ALLOWED_REPLAY_SPEEDS,
  createInitialReplayState,
  partitionHydrographByQuality,
  seekHydrographReplay,
  sliceHydrographInterval,
  stepHydrographReplay,
  summarizeHydrograph,
  summarizeRetrospectiveThresholds,
  type PreparedHydrographResult,
  type ReplaySpeedMultiplier,
} from "@/lib/history/hydrographCore";
import { downloadExportFile } from "@/lib/history/publicHistoryDownload";
import { displayHistoricalInstant } from "@/lib/history/normalize";

type ReadyHydrograph = Extract<PreparedHydrographResult, { status: "ready" }>;

const sampleMinutes = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
const qualityLabels = { valid: "válida", adjusted: "ajustada", suspect: "suspeita", missing: "ausente" };

function formatStageAxis(stageCm: number, unit: "cm" | "m"): string {
  if (unit === "m") {
    return `${(stageCm / 100).toFixed(2).replace(".", ",")} m`;
  }
  return `${sampleMinutes.format(stageCm)} cm`;
}

export function HistoricalHydrographViewer({
  hydrograph,
  exportProvenance,
}: Readonly<{
  hydrograph: ReadyHydrograph;
  exportProvenance?: ExportProvenanceInput;
}>) {
  const [rangeStartIdx, setRangeStartIdx] = useState(0);
  const [rangeEndIdx, setRangeEndIdx] = useState(
    Math.max(1, hydrograph.points.length - 1),
  );
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [showUtc, setShowUtc] = useState(false);
  const [variable, setVariable] = useState<"stage" | "rain" | "discharge">("stage");
  const controlId = useId();
  const formatTime = (ms: number) => displayHistoricalInstant(ms, showUtc);

  useEffect(() => {
    setRangeStartIdx(0);
    setRangeEndIdx(Math.max(1, hydrograph.points.length - 1));
    setExportMessage(null);
    setVariable("stage");
  }, [hydrograph]);

  const activeHydrograph: ReadyHydrograph = useMemo(() => {
    const startPt = hydrograph.points[rangeStartIdx] ?? hydrograph.points[0];
    const endPt =
      hydrograph.points[rangeEndIdx] ?? hydrograph.points.at(-1);
    if (!startPt || !endPt || endPt.epochMs <= startPt.epochMs) {
      return hydrograph;
    }
    const sliced = sliceHydrographInterval(
      hydrograph,
      startPt.epochMs,
      endPt.epochMs,
    );
    return sliced.status === "ready" ? sliced : hydrograph;
  }, [hydrograph, rangeStartIdx, rangeEndIdx]);

  const thresholdSummaries = useMemo(
    () => summarizeRetrospectiveThresholds(activeHydrograph),
    [activeHydrograph],
  );
  const metrics = useMemo(() => summarizeHydrograph(activeHydrograph), [activeHydrograph]);
  const { runs, suspect } = useMemo(() => partitionHydrographByQuality(activeHydrograph), [activeHydrograph]);
  const hasRain = hydrograph.points.some((pt) => pt.rainMm != null);
  const hasDischarge = hydrograph.points.some((pt) => pt.dischargeM3s != null);
  const auxiliary = variable !== "stage";
  const variableName = variable === "discharge" ? "Vazão" : "Chuva";
  const auxiliaryUnit = variable === "discharge" ? "m³/s" : "mm";
  const auxiliaryKey = variable === "discharge" ? "dischargeM3s" : "rainMm";
  const auxiliaryPoints = activeHydrograph.points.filter((pt) => pt[auxiliaryKey] != null);

  const [replay, setReplay] = useState(() =>
    createInitialReplayState(activeHydrograph),
  );

  useEffect(() => {
    setReplay(createInitialReplayState(activeHydrograph));
  }, [activeHydrograph]);

  useEffect(() => {
    if (!replay.isPlaying) return undefined;
    const timer = window.setInterval(() => {
      setReplay((prev) => stepHydrographReplay(activeHydrograph, prev));
    }, 450);
    return () => window.clearInterval(timer);
  }, [replay.isPlaying, activeHydrograph]);

  const resolvedProvenance: ExportProvenanceInput = useMemo(
    () =>
      exportProvenance ?? {
        datasetId: `synthetic-${activeHydrograph.stationId.toLowerCase()}`,
        title: activeHydrograph.stationName,
        stationId: activeHydrograph.stationId,
        stationName: activeHydrograph.stationName,
        source: "Série sintética para validação de replay",
        classification: "synthetic",
        authorizationStatus: "synthetic",
        unit: activeHydrograph.nativeStageUnit,
        timezone: "UTC",
        sourceOffset: "UTC",
        crosswalkValidated: false,
        datumContinuityVerified: false,
      },
    [exportProvenance, activeHydrograph],
  );

  function handleExport(format: ExportFormat) {
    const result = exportHydrographSeries(
      activeHydrograph,
      resolvedProvenance,
      format,
    );
    if (result.status === "blocked") {
      setExportMessage(result.message);
      return;
    }
    setExportMessage(null);
    downloadExportFile(result.filename, result.content, result.mimeType);
  }

  const width = 680;
  const height = 230;
  const padLeft = 56;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 32;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const thresholdValues = thresholdSummaries.map(
    ({ reference }) => reference.stageCm,
  );
  const minY = auxiliary ? 0 : Math.min(
    activeHydrograph.minPoint.stageCm,
    ...thresholdValues,
  ) * 0.94;
  const maxY = auxiliary ? Math.max(1, ...auxiliaryPoints.map((pt) => pt[auxiliaryKey]!)) * 1.05 : Math.max(
    activeHydrograph.maxPoint.stageCm,
    ...thresholdValues,
  ) * 1.05;
  const spanY = Math.max(maxY - minY, 1);
  const axisLabel = (value: number) => sampleMinutes.format(
    !auxiliary && activeHydrograph.nativeStageUnit === "m" ? value / 100 : value,
  );
  const spanX = Math.max(
    activeHydrograph.endEpochMs - activeHydrograph.startEpochMs,
    1,
  );

  const toX = (ms: number) =>
    padLeft + ((ms - activeHydrograph.startEpochMs) / spanX) * plotW;
  const toY = (cm: number) =>
    padTop + plotH - ((cm - minY) / spanY) * plotH;

  const cursorX = toX(replay.cursorEpochMs);

  const isSyntheticReplay = resolvedProvenance.classification === "synthetic";
  if ((!exportProvenance && !activeHydrograph.synthetic) ||
    resolvedProvenance.stationId !== activeHydrograph.stationId ||
    resolvedProvenance.unit !== activeHydrograph.nativeStageUnit ||
    resolvedProvenance.crosswalkValidated !== false ||
    (activeHydrograph.synthetic === true) !== isSyntheticReplay) {
    return <p role="status">Procedência da série incompatível. Replay indisponível.</p>;
  }
  const canExport = resolvedProvenance.authorizationStatus === (isSyntheticReplay ? "synthetic" : "authorized");

  return (
    <div
      className="hydrograph-viewer"
      data-series-classification={resolvedProvenance.classification}
    >
      <div
        className={`hydrograph-origin-banner ${
          isSyntheticReplay ? "is-synthetic" : "is-local-authorized"
        }`}
        role="note"
      >
        <span className="hydrograph-origin-pill">
          {isSyntheticReplay
            ? "Replay sintético · dados fictícios"
            : "Série processada · acervo local restrito"}
        </span>
        <span>
          {isSyntheticReplay
            ? "Esta reprodução utiliza uma série sintética de validação e não representa medição real."
            : `${resolvedProvenance.source} · crosswalkValidated: false.`}
        </span>
        <strong>{resolvedProvenance.stationName} · {resolvedProvenance.stationId}</strong>
        <span>Régua própria · Cadência nominal de {hydrograph.nominalCadenceMinutes} min · Sem ligação ao mapa.</span>
      </div>

      <div className="hydrograph-summary-row" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 135px), 1fr))" }}>
        <div>
          <span>Pico de nível no recorte</span>
          <strong>{metrics.peak ? formatStageAxis(metrics.peak.stageCm, activeHydrograph.nativeStageUnit) : "Indisponível"}</strong>
          {metrics.peak && <small>{formatTime(metrics.peak.epochMs)}</small>}
        </div>
        <div>
          <span>Nível mínimo no recorte</span>
          <strong>{metrics.minimum ? formatStageAxis(metrics.minimum.stageCm, activeHydrograph.nativeStageUnit) : "Indisponível"}</strong>
          {metrics.minimum && <small>{formatTime(metrics.minimum.epochMs)}</small>}
        </div>
        <div>
          <span>Cobertura entre amostras</span>
          <strong>{sampleMinutes.format(metrics.coverageFraction * 100)}%</strong>
          <small>{metrics.usableCount} leituras utilizáveis de {activeHydrograph.points.length} numéricas</small>
        </div>
        <div>
          <span>Tempo até o pico</span>
          <strong>{metrics.timeToPeakMs === null ? "Indisponível" : `${sampleMinutes.format(metrics.timeToPeakMs / 60_000)} min`}</strong>
          <small>Desde a primeira amostra do recorte</small>
        </div>
        <div>
          <span>Maior alta / maior queda</span>
          <strong>{[metrics.riseCmH, metrics.fallCmH].map((rate) => rate === null ? "—" : sampleMinutes.format(rate)).join(" / ")}</strong>
          <small>cm/h entre pares consecutivos</small>
        </div>
        <div>
          <span>Lacunas preservadas</span>
          <strong>{activeHydrograph.gaps.length}</strong>
          <small>Sem interpolação linear</small>
        </div>
        {activeHydrograph.unresolvedConflictCount > 0 && (
          <div>
            <span>Conflitos não resolvidos</span>
            <strong>{activeHydrograph.unresolvedConflictCount}</strong>
            <small>Excluídos da curva</small>
          </div>
        )}
        {activeHydrograph.hasCompatibleRainfall &&
          activeHydrograph.totalRainMm !== null && (
            <div>
              <span>Chuva compatível</span>
              <strong>
                {activeHydrograph.totalRainMm.toFixed(1).replace(".", ",")} mm
              </strong>
              <small>Acumulado no recorte</small>
            </div>
          )}
      </div>

      <div className="hydrograph-interval-controls">
        <label>Relógio do replay{" "}
          <select value={showUtc ? "utc" : "civil"} onChange={(e) => setShowUtc(e.target.value === "utc")}>
            <option value="civil">America/Sao_Paulo</option>
            <option value="utc">UTC</option>
          </select>
        </label>
        {(hasRain || hasDischarge) && <label>Variável{" "}
          <select value={variable} onChange={(e) => setVariable(e.target.value as typeof variable)}>
            <option value="stage">Nível</option>
            {hasRain && <option value="rain">Chuva por leitura</option>}
            {hasDischarge && <option value="discharge">Vazão publicada</option>}
          </select>
        </label>}
      </div>
      <p className="history-section-caption">
        {auxiliary ? `${variableName} (${auxiliaryUnit}) nos horários com cota, sem inferir acumulados ou vazões.`
          : `Nível (${activeHydrograph.nativeStageUnit}) · Vermelho indica o pico utilizável.`}
        {" "}{formatTime(activeHydrograph.startEpochMs)} a {formatTime(activeHydrograph.endEpochMs)}.
        {" "}Faixas âmbar marcam lacunas. Os indicadores excluem amostras suspeitas e medem apenas o recorte exibido.
      </p>
      {!auxiliary && suspect.length > 0 && (
        <p className="history-obs-note">
          {suspect.length} {suspect.length === 1 ? "leitura suspeita" : "leituras suspeitas"} em
          pontos vazados. Essas amostras ficam fora da curva, dos extremos e da cobertura.
        </p>
      )}
      {auxiliary && auxiliaryPoints.length === 0 && <p role="status">Sem leitura desta variável no recorte.</p>}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="hydrograph-svg"
        role="img"
        aria-label={`${auxiliary ? variableName : "Hidrograma"} de ${activeHydrograph.stationName}`}
      >
        <text x={4} y={padTop} fontSize={12}>{axisLabel(minY + spanY)}</text>
        <text x={4} y={padTop + plotH} fontSize={12}>{axisLabel(minY)}</text>
        <text x={padLeft} y={height - 10} fontSize={13}>{formatTime(activeHydrograph.startEpochMs)}</text>
        <text x={width - padRight} textAnchor="end" y={height - 10} fontSize={13}>{formatTime(activeHydrograph.endEpochMs)}</text>
        {/* Preserved telemetry gaps */}
        {activeHydrograph.gaps.map((gap) => {
          const x1 = toX(Date.parse(gap.startUtc));
          const x2 = toX(Date.parse(gap.endUtc));
          return (
            <rect
              key={`${gap.startUtc}-${gap.endUtc}`}
              x={x1}
              y={padTop}
              width={Math.max(x2 - x1, 2)}
              height={plotH}
              fill="rgba(217, 119, 6, 0.13)"
            />
          );
        })}

        {/* Unresolved conflict markers (never interpolated or resolved arbitrarily) */}
        {activeHydrograph.conflicts
          .filter(
            (conflict) =>
              conflict.epochMs >= activeHydrograph.startEpochMs &&
              conflict.epochMs <= activeHydrograph.endEpochMs,
          )
          .map((conflict) => {
            const cx = toX(conflict.epochMs);
            return (
              <g key={`conflict-${conflict.timestampUtc}`}>
                <line
                  x1={cx}
                  x2={cx}
                  y1={padTop}
                  y2={padTop + plotH}
                  stroke="#dc2626"
                  strokeDasharray="3 3"
                  strokeWidth={1.4}
                />
                <circle cx={cx} cy={padTop + 8} r={4} fill="#dc2626">
                  <title>
                    {`Conflito em ${formatTime(conflict.epochMs)} (${conflict.candidates.length} registros divergentes)`}
                  </title>
                </circle>
              </g>
            );
          })}

        {/* Analytical reference lines for this station */}
        {!auxiliary && thresholdSummaries.map(({ reference: th }) => {
          const y = toY(th.stageCm);
          return (
            <g key={th.id}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke="#b45309"
                strokeDasharray="4 4"
                strokeWidth={1}
              />
              <text x={padLeft + 4} y={y - 4} fontSize={10} fill="#92400e">
                {th.nativeDisplayLabel} · referência retrospectiva ({th.referenceDate})
              </text>
            </g>
          );
        })}

        {/* Discontinuous polyline segments (never bridging gaps) */}
        {auxiliary ? auxiliaryPoints.map((pt) => (
          <circle key={pt.epochMs} cx={toX(pt.epochMs)} cy={toY(pt[auxiliaryKey]!)} r={3} fill="#1764d2">
            <title>{formatTime(pt.epochMs)} · {sampleMinutes.format(pt[auxiliaryKey]!)} {auxiliaryUnit}</title>
          </circle>
        )) : runs.map((points) => {
          if (points.length === 1) {
            const pt = points[0];
            return (
              <circle
                key={pt.epochMs}
                cx={toX(pt.epochMs)}
                cy={toY(pt.stageCm)}
                r={3}
                fill="#1764d2"
              >
                <title>{formatTime(pt.epochMs)} · {formatStageAxis(pt.stageCm, activeHydrograph.nativeStageUnit)}</title>
              </circle>
            );
          }
          const ptsAttr = points
            .map((pt) => `${toX(pt.epochMs).toFixed(1)},${toY(pt.stageCm).toFixed(1)}`)
            .join(" ");
          return (
            <polyline
              key={points[0].epochMs}
              fill="none"
              stroke="#1764d2"
              strokeWidth={2.2}
              points={ptsAttr}
            />
          );
        })}

        {!auxiliary && suspect.map(pt => (
          <circle key={pt.epochMs} cx={toX(pt.epochMs)} cy={toY(pt.stageCm)}
            r={3.5} stroke="#92400e" strokeWidth={1.8} fill="white">
            <title>{formatTime(pt.epochMs)} · {formatStageAxis(pt.stageCm, activeHydrograph.nativeStageUnit)} · suspeita</title>
          </circle>
        ))}

        {/* Peak marker */}
        {!auxiliary && metrics.peak && <circle
          cx={toX(metrics.peak.epochMs)}
          cy={toY(metrics.peak.stageCm)}
          r={4.5}
          fill="#b91c1c"
        />}

        {/* Replay temporal cursor */}
        <line
          x1={cursorX}
          x2={cursorX}
          y1={padTop}
          y2={padTop + plotH}
          stroke="#0f2f5f"
          strokeWidth={1.6}
        />
      </svg>

      {activeHydrograph.unresolvedConflictCount > 0 && (
        <div className="history-obs-note" role="status">
          <strong>
            Conflitos de timestamp não resolvidos ({activeHydrograph.unresolvedConflictCount})
          </strong>
          <ul>
            {activeHydrograph.conflicts.map((conflict) => (
              <li key={conflict.timestampUtc}>
                <code>{conflict.timestampUtc}</code>:{" "}
                {conflict.candidates
                  .map(
                    (c) =>
                      `${c.stageCm === null ? "ausente" : formatStageAxis(c.stageCm, activeHydrograph.nativeStageUnit)} (${qualityLabels[c.qualityFlag]})`,
                  )
                  .join(" vs. ")}
              </li>
            ))}
          </ul>
        </div>
      )}

      {thresholdSummaries.length > 0 && (
        <div className="history-obs-note">
          <strong>Limiares analíticos retrospectivos da estação</strong>
          <ul>
            {thresholdSummaries.map(({ reference, aboveMs, coveredMs, firstCrossing, lastCrossing, startsAbove, endsAbove }) => (
              <li key={reference.id}>
                {reference.label} · {reference.nativeDisplayLabel}
                {" "}({reference.referenceDate}, {reference.source})
                <br />
                {aboveMs === null
                  ? "Cobertura insuficiente no recorte."
                  : `Duração amostral acima: ${sampleMinutes.format(aboveMs / 60_000)} min. ` +
                    `Cobertura: ${sampleMinutes.format(coveredMs / 60_000)} de ${sampleMinutes.format(spanX / 60_000)} min do recorte.`}
                {firstCrossing && <p>Primeira mudança de lado entre {formatTime(Date.parse(firstCrossing.fromUtc))} e {formatTime(Date.parse(firstCrossing.toUtc))}.</p>}
                {lastCrossing && firstCrossing?.toUtc !== lastCrossing.toUtc && <p>Última mudança de lado entre {formatTime(Date.parse(lastCrossing.fromUtc))} e {formatTime(Date.parse(lastCrossing.toUtc))}.</p>}
                {startsAbove && <p>Já acima no início. O início da excedência é desconhecido.</p>}
                {endsAbove && <p>Ainda acima no fim. O término da excedência é desconhecido.</p>}
              </li>
            ))}
          </ul>
          <p>
            Somam-se apenas intervalos entre duas leituras válidas consecutivas acima do limiar.
            A cobertura também inclui os pares no limiar ou abaixo dele. Lacunas, conflitos,
            leituras suspeitas e cruzamentos sem horário confirmado ficam de fora.
            A duração descreve o recorte amostral, sem comprovar permanência contínua.
          </p>
          <p>Referências documentais sem vigência operacional confirmada. A amostra não comprova inundação física.</p>
        </div>
      )}

      <div className="hydrograph-replay-bar">
        <div className="hydrograph-replay-buttons">
          <button
            type="button"
            className="secondary-action-btn"
            onClick={() =>
              setReplay((prev) =>
                prev.atEnd
                  ? { ...createInitialReplayState(activeHydrograph), speed: prev.speed, isPlaying: true }
                  : { ...prev, isPlaying: !prev.isPlaying },
              )
            }
          >
            {replay.isPlaying ? "Pausar" : "Reproduzir evolução"}
          </button>

          <fieldset className="replay-speed-group">
            <legend className="sr-only">Velocidade do replay</legend>
            {ALLOWED_REPLAY_SPEEDS.map((spd: ReplaySpeedMultiplier) => (
              <button
                key={spd}
                type="button"
                className={`stage-chip ${replay.speed === spd ? "active" : ""}`}
                aria-pressed={replay.speed === spd}
                onClick={() => setReplay((prev) => ({ ...prev, speed: spd }))}
              >
                {spd}×
              </button>
            ))}
          </fieldset>
        </div>

        <input
          type="range"
          aria-label="Cursor temporal do hidrograma"
          min={activeHydrograph.startEpochMs}
          max={activeHydrograph.endEpochMs}
          step={activeHydrograph.nominalCadenceMinutes * 60 * 1000}
          value={replay.cursorEpochMs}
          aria-valuetext={formatTime(replay.cursorEpochMs)}
          onChange={(e) =>
            setReplay((prev) =>
              seekHydrographReplay(
                activeHydrograph,
                { ...prev, isPlaying: false },
                Number(e.target.value),
              ),
            )
          }
        />

        <p className="hydrograph-cursor-readout" role="status" aria-live="polite">
          {replay.activeConflict
            ? `Instante ${formatTime(replay.activeConflict.epochMs)}: CONFLITO NÃO RESOLVIDO (${replay.activeConflict.candidates.length} registros divergentes, sem interpolação).`
            : replay.isInsideGap || !replay.activePoint
              ? `Instante ${formatTime(replay.cursorEpochMs)}: LACUNA TELEMÉTRICA (nenhuma medição interpolada).`
              : `${formatTime(replay.activePoint.epochMs)} · ${auxiliary
                  ? replay.activePoint[auxiliaryKey] == null ? `${variableName} indisponível` : `${variableName} ${sampleMinutes.format(replay.activePoint[auxiliaryKey])} ${auxiliaryUnit}`
                  : `Nível ${formatStageAxis(replay.activePoint.stageCm, activeHydrograph.nativeStageUnit)}`} · ${qualityLabels[replay.activePoint.qualityFlag]}`}
        </p>

        {hydrograph.points.length > 2 && (
          <div className="hydrograph-interval-controls">
            <label htmlFor={`hydro-start-${controlId}`}>
              Início do intervalo:
            </label>
            <select
              id={`hydro-start-${controlId}`}
              style={{ maxWidth: "100%" }}
              value={rangeStartIdx}
              onChange={(e) => {
                const next = Number(e.target.value);
                setRangeStartIdx(Math.min(next, rangeEndIdx - 1));
              }}
            >
              {hydrograph.points.slice(0, -1).map((pt) => (
                <option key={pt.index} value={pt.index}>
                  {formatTime(pt.epochMs)}
                </option>
              ))}
            </select>

            <label htmlFor={`hydro-end-${controlId}`}>
              Fim do intervalo:
            </label>
            <select
              id={`hydro-end-${controlId}`}
              style={{ maxWidth: "100%" }}
              value={rangeEndIdx}
              onChange={(e) => {
                const next = Number(e.target.value);
                setRangeEndIdx(Math.max(next, rangeStartIdx + 1));
              }}
            >
              {hydrograph.points.slice(1).map((pt) => (
                <option key={pt.index} value={pt.index}>
                  {formatTime(pt.epochMs)}
                </option>
              ))}
            </select>
            <button type="button" className="stage-chip"
              disabled={rangeStartIdx === 0 && rangeEndIdx === hydrograph.points.length - 1}
              onClick={() => { setRangeStartIdx(0); setRangeEndIdx(hydrograph.points.length - 1); }}>
              Restaurar intervalo
            </button>
          </div>
        )}

        {canExport ? <>
        <p className="hydrograph-export-hint">
          Exportações autorizadas do recorte ativo ({isSyntheticReplay ? "série sintética" : "série local"}):
          Markdown (resumo legível), CSV (tabela com cabeçalho de procedência),
          JSON (série e lacunas) ou Metadados (somente resumo de qualidade).
        </p>
        <div className="hydrograph-replay-buttons" aria-label="Exportar série autorizada">
          <button
            type="button"
            className="stage-chip"
            onClick={() => handleExport("markdown")}
          >
            Exportar Markdown
          </button>
          <button
            type="button"
            className="stage-chip"
            onClick={() => handleExport("csv")}
          >
            Exportar CSV
          </button>
          <button
            type="button"
            className="stage-chip"
            onClick={() => handleExport("json")}
          >
            Exportar JSON
          </button>
          <button
            type="button"
            className="stage-chip"
            onClick={() => handleExport("metadata")}
          >
            Exportar metadados
          </button>
        </div>
        {exportMessage && <p role="alert">{exportMessage}</p>}
        </> : <p className="hydrograph-export-hint">Exportação bloqueada. A consulta desta série é restrita.</p>}
      </div>
    </div>
  );
}
