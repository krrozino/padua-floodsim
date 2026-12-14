"use client";

import { useEffect, useMemo, useState } from "react";
import {
  exportHydrographSeries,
  type ExportFormat,
  type ExportProvenanceInput,
} from "@/lib/history/exportFormats";
import {
  ALLOWED_REPLAY_SPEEDS,
  createInitialReplayState,
  seekHydrographReplay,
  sliceHydrographInterval,
  stepHydrographReplay,
  summarizeRetrospectiveThresholds,
  type PreparedHydrographResult,
  type ReplaySpeedMultiplier,
} from "@/lib/history/hydrographCore";
import { downloadExportFile } from "@/lib/history/publicHistoryDownload";

type ReadyHydrograph = Extract<PreparedHydrographResult, { status: "ready" }>;

const sampleMinutes = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });

function formatStageAxis(stageCm: number, unit: "cm" | "m"): string {
  if (unit === "m") {
    return `${(stageCm / 100).toFixed(2).replace(".", ",")} m`;
  }
  return `${Math.round(stageCm)} cm`;
}

function formatUtcMinus3(epochMs: number): string {
  const brt = new Date(epochMs - 3 * 60 * 60 * 1000);
  const dd = String(brt.getUTCDate()).padStart(2, "0");
  const mm = String(brt.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(brt.getUTCHours()).padStart(2, "0");
  const min = String(brt.getUTCMinutes()).padStart(2, "0");
  return `${dd}/${mm} ${hh}:${min} (UTC−3)`;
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

  useEffect(() => {
    setRangeStartIdx(0);
    setRangeEndIdx(Math.max(1, hydrograph.points.length - 1));
    setExportMessage(null);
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
  const minY = Math.min(
    activeHydrograph.minPoint.stageCm,
    ...thresholdValues,
  ) * 0.94;
  const maxY = Math.max(
    activeHydrograph.maxPoint.stageCm,
    ...thresholdValues,
  ) * 1.05;
  const spanY = Math.max(maxY - minY, 1);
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
            : "Série histórica local autorizada"}
        </span>
        <span>
          {isSyntheticReplay
            ? "Esta reprodução utiliza uma série sintética de validação e não representa medição real."
            : `Série processada do acervo local (${resolvedProvenance.stationId}) · crosswalkValidated: false.`}
        </span>
      </div>

      <div className="hydrograph-summary-row">
        <div>
          <span>Pico no recorte</span>
          <strong>
            {formatStageAxis(
              activeHydrograph.maxPoint.stageCm,
              activeHydrograph.nativeStageUnit,
            )}
          </strong>
          <small>{formatUtcMinus3(activeHydrograph.maxPoint.epochMs)}</small>
        </div>
        <div>
          <span>Mínimo no recorte</span>
          <strong>
            {formatStageAxis(
              activeHydrograph.minPoint.stageCm,
              activeHydrograph.nativeStageUnit,
            )}
          </strong>
          <small>{formatUtcMinus3(activeHydrograph.minPoint.epochMs)}</small>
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

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="hydrograph-svg"
        role="img"
        aria-label={`Hidrograma verificado de ${activeHydrograph.stationName}`}
      >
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
                    {`Conflito em ${formatUtcMinus3(conflict.epochMs)} (${conflict.candidates.length} registros divergentes)`}
                  </title>
                </circle>
              </g>
            );
          })}

        {/* Analytical reference lines for this station */}
        {thresholdSummaries.map(({ reference: th }) => {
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
        {activeHydrograph.segments.map((seg) => {
          if (seg.points.length === 1) {
            const pt = seg.points[0];
            return (
              <circle
                key={`seg-pt-${seg.segmentIndex}`}
                cx={toX(pt.epochMs)}
                cy={toY(pt.stageCm)}
                r={3}
                fill="#1764d2"
              />
            );
          }
          const ptsAttr = seg.points
            .map((pt) => `${toX(pt.epochMs).toFixed(1)},${toY(pt.stageCm).toFixed(1)}`)
            .join(" ");
          return (
            <polyline
              key={`seg-${seg.segmentIndex}`}
              fill="none"
              stroke="#1764d2"
              strokeWidth={2.2}
              points={ptsAttr}
            />
          );
        })}

        {/* Peak marker */}
        <circle
          cx={toX(activeHydrograph.maxPoint.epochMs)}
          cy={toY(activeHydrograph.maxPoint.stageCm)}
          r={4.5}
          fill="#b91c1c"
        />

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
                      `${c.stageCm === null ? "ausente" : formatStageAxis(c.stageCm, activeHydrograph.nativeStageUnit)} (${c.qualityFlag})`,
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
            {thresholdSummaries.map(({ reference, aboveMs, coveredMs }) => (
              <li key={reference.id}>
                {reference.label} · {reference.nativeDisplayLabel}
                {" "}({reference.referenceDate}, {reference.source})
                <br />
                {aboveMs === null
                  ? "Cobertura insuficiente no recorte."
                  : `Duração amostral acima: ${sampleMinutes.format(aboveMs / 60_000)} min. ` +
                    `Cobertura: ${sampleMinutes.format(coveredMs / 60_000)} de ${sampleMinutes.format(spanX / 60_000)} min do recorte.`}
              </li>
            ))}
          </ul>
          <p>
            Somam-se apenas intervalos entre duas leituras válidas consecutivas acima do limiar.
            A cobertura também inclui os pares no limiar ou abaixo dele. Lacunas, conflitos,
            leituras suspeitas e cruzamentos sem horário confirmado ficam de fora.
            A duração descreve o recorte amostral, sem comprovar permanência contínua.
          </p>
          <p>Boletins com vigência desconhecida aparecem no detalhe do evento.</p>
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
                  ? { ...createInitialReplayState(activeHydrograph), isPlaying: true }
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
            ? `Instante ${formatUtcMinus3(replay.activeConflict.epochMs)}: CONFLITO NÃO RESOLVIDO (${replay.activeConflict.candidates.length} registros divergentes, sem interpolação).`
            : replay.isInsideGap || !replay.activePoint
              ? `Instante ${formatUtcMinus3(replay.cursorEpochMs)}: LACUNA TELEMÉTRICA (nenhuma medição interpolada).`
              : `Instante ${formatUtcMinus3(replay.activePoint.epochMs)}: nível ${formatStageAxis(replay.activePoint.stageCm, activeHydrograph.nativeStageUnit)}.`}
        </p>

        {hydrograph.points.length > 3 && (
          <div className="hydrograph-interval-controls">
            <label htmlFor={`hydro-start-${hydrograph.stationId}`}>
              Início do intervalo:
            </label>
            <select
              id={`hydro-start-${hydrograph.stationId}`}
              value={rangeStartIdx}
              onChange={(e) => {
                const next = Number(e.target.value);
                setRangeStartIdx(Math.min(next, rangeEndIdx - 1));
              }}
            >
              {hydrograph.points.slice(0, -1).map((pt) => (
                <option key={pt.index} value={pt.index}>
                  {formatUtcMinus3(pt.epochMs)}
                </option>
              ))}
            </select>

            <label htmlFor={`hydro-end-${hydrograph.stationId}`}>
              Fim do intervalo:
            </label>
            <select
              id={`hydro-end-${hydrograph.stationId}`}
              value={rangeEndIdx}
              onChange={(e) => {
                const next = Number(e.target.value);
                setRangeEndIdx(Math.max(next, rangeStartIdx + 1));
              }}
            >
              {hydrograph.points.slice(1).map((pt) => (
                <option key={pt.index} value={pt.index}>
                  {formatUtcMinus3(pt.epochMs)}
                </option>
              ))}
            </select>
          </div>
        )}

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
      </div>
    </div>
  );
}
