"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ANA_DISPLAY_ZONE,
  type AnaStage,
  type AnaTimestampConflict,
} from "@/lib/hydro/anaContract";
import {
  RIO_AGORA_RANGE_OPTIONS,
  buildRioAgoraChartModel,
  getRioAgoraReferenceLines,
  type RioAgoraChartPoint,
  type RioAgoraRangeKey,
} from "@/lib/hydro/windowMetrics";

const brtDateTime = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE,
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const brtShortTime = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const brtShortDate = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE,
  day: "2-digit",
  month: "2-digit",
});

const levelFmt = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

const cmFmt = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

function formatSourceClockLabel(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) return value;
  return `${match[3]}/${match[2]} ${match[4]}:${match[5]} (fonte)`;
}

function formatChartTimestamp(
  measuredAt: string,
  unconfirmedClock: boolean,
): string {
  if (unconfirmedClock) {
    return formatSourceClockLabel(measuredAt);
  }
  const parsed = new Date(measuredAt);
  if (!Number.isFinite(parsed.getTime())) return measuredAt;
  return `${brtDateTime.format(parsed)} (BRT)`;
}

function formatAxisTick(
  epochMs: number,
  spanMs: number,
  unconfirmedClock: boolean,
): string {
  const d = new Date(epochMs);
  if (!Number.isFinite(d.getTime())) return "";
  if (unconfirmedClock) {
    const iso = d.toISOString();
    return spanMs > 36 * 3_600_000
      ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}`
      : iso.slice(11, 16);
  }
  return spanMs > 36 * 3_600_000
    ? brtShortDate.format(d)
    : brtShortTime.format(d);
}

function parseUtcDateTimeInput(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed}:00Z`);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(trimmed)) {
    return Date.parse(`${trimmed}Z`);
  }
  return Date.parse(trimmed);
}

export function RioAgoraChart({
  rows,
  stationId,
  source,
  unconfirmedClock,
  cadenceMs,
  conflicts,
  selectedRange,
  availableRanges,
  onSelectRange,
  isLoadingRange = false,
  rangeError = null,
}: {
  rows: readonly AnaStage[];
  stationId: string;
  source: string;
  unconfirmedClock: boolean;
  cadenceMs?: number;
  conflicts?: readonly AnaTimestampConflict[];
  selectedRange: RioAgoraRangeKey;
  availableRanges: readonly string[];
  onSelectRange: (
    range: RioAgoraRangeKey,
    customFrom?: string,
    customTo?: string,
  ) => void;
  isLoadingRange?: boolean;
  rangeError?: string | null;
}) {
  const clipId = useId().replace(/:/g, "");
  const availableSet = useMemo(
    () => new Set(availableRanges),
    [availableRanges],
  );

  const model = useMemo(
    () =>
      buildRioAgoraChartModel(rows, {
        unconfirmedClock,
        cadenceMs,
        conflicts,
      }),
    [rows, unconfirmedClock, cadenceMs, conflicts],
  );

  const referenceLines = useMemo(
    () =>
      getRioAgoraReferenceLines({
        stationId,
        source,
        unit: "m",
      }),
    [stationId, source],
  );

  const [zoomFactor, setZoomFactor] = useState<1 | 2 | 4>(1);
  const [panRatio, setPanRatio] = useState(1); // 1 = anchored at latest end
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const pointRefs = useRef<Map<number, SVGCircleElement>>(new Map());

  useEffect(() => {
    setZoomFactor(1);
    setPanRatio(1);
    setActiveIndex(model.points.length > 0 ? model.points.length - 1 : null);
  }, [selectedRange, model.points.length]);

  const totalSpanMs = Math.max(model.endMs - model.startMs, 15 * 60_000);
  const viewSpanMs = totalSpanMs / zoomFactor;
  const maxPanMs = Math.max(totalSpanMs - viewSpanMs, 0);
  const viewStartMs = model.startMs + maxPanMs * panRatio;
  const viewEndMs = viewStartMs + viewSpanMs;

  const visiblePoints = useMemo(
    () =>
      model.points.filter(
        (pt) => pt.epochMs >= viewStartMs && pt.epochMs <= viewEndMs,
      ),
    [model.points, viewStartMs, viewEndMs],
  );

  const activePoint: RioAgoraChartPoint | null = useMemo(() => {
    if (model.points.length === 0) return null;
    if (
      activeIndex !== null &&
      activeIndex >= 0 &&
      activeIndex < model.points.length
    ) {
      return model.points[activeIndex];
    }
    return visiblePoints[visiblePoints.length - 1] ?? model.points[model.points.length - 1];
  }, [activeIndex, model.points, visiblePoints]);

  const rovedIndex = useMemo(() => {
    if (visiblePoints.length === 0) return -1;
    if (
      activePoint &&
      visiblePoints.some((pt) => pt.index === activePoint.index)
    ) {
      return activePoint.index;
    }
    return visiblePoints[visiblePoints.length - 1].index;
  }, [visiblePoints, activePoint]);

  const width = 640;
  const height = 228;
  const padLeft = 52;
  const padRight = 16;
  const padTop = 18;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const refMax =
    referenceLines.length > 0
      ? Math.max(...referenceLines.map((line) => line.stageM))
      : 0;
  const rawMinY =
    model.points.length > 0
      ? Math.max(0, Math.floor((model.minStageM - 0.1) * 10) / 10)
      : 0;
  const rawMaxY =
    model.points.length > 0
      ? Math.ceil(Math.max(model.maxStageM + 0.15, refMax + 0.12) * 10) / 10
      : Math.max(3.2, refMax + 0.12);
  const spanY = Math.max(rawMaxY - rawMinY, 0.5);

  const toX = (ms: number) =>
    padLeft + ((ms - viewStartMs) / Math.max(viewEndMs - viewStartMs, 1)) * plotW;
  const toY = (m: number) =>
    padTop + plotH - ((m - rawMinY) / spanY) * plotH;

  const yTicks = useMemo(() => {
    const step = spanY > 2.5 ? 0.8 : spanY > 1.2 ? 0.5 : 0.25;
    const ticks: number[] = [];
    for (
      let v = Math.ceil(rawMinY / step) * step;
      v <= rawMaxY + 0.001;
      v += step
    ) {
      ticks.push(Math.round(v * 100) / 100);
    }
    return ticks;
  }, [rawMinY, rawMaxY, spanY]);

  const xTicks = useMemo(() => {
    const count = 4;
    return Array.from({ length: count + 1 }, (_, idx) => {
      const ratio = idx / count;
      return viewStartMs + ratio * (viewEndMs - viewStartMs);
    });
  }, [viewStartMs, viewEndMs]);

  const hasDisabledRanges = RIO_AGORA_RANGE_OPTIONS.some(
    (opt) => !availableSet.has(opt.key),
  );

  function handlePointKeyDown(
    event: React.KeyboardEvent<SVGCircleElement>,
    pointIdxInVisible: number,
  ) {
    let targetVisibleIdx: number | null = null;
    if (event.key === "ArrowRight") {
      targetVisibleIdx = Math.min(
        visiblePoints.length - 1,
        pointIdxInVisible + 1,
      );
    } else if (event.key === "ArrowLeft") {
      targetVisibleIdx = Math.max(0, pointIdxInVisible - 1);
    } else if (event.key === "Home") {
      targetVisibleIdx = 0;
    } else if (event.key === "End") {
      targetVisibleIdx = visiblePoints.length - 1;
    }
    if (targetVisibleIdx === null) return;
    event.preventDefault();
    const targetPoint = visiblePoints[targetVisibleIdx];
    if (!targetPoint) return;
    setActiveIndex(targetPoint.index);
    pointRefs.current.get(targetPoint.index)?.focus();
  }

  function handleZoomIn() {
    setZoomFactor((prev) => (prev === 1 ? 2 : 4));
  }

  function handleZoomOut() {
    setZoomFactor((prev) => {
      const next = prev === 4 ? 2 : 1;
      if (next === 1) setPanRatio(1);
      return next;
    });
  }

  function handleZoomReset() {
    setZoomFactor(1);
    setPanRatio(1);
  }

  function handleCustomSubmit(event: React.FormEvent) {
    event.preventDefault();
    const fromMs = parseUtcDateTimeInput(customFrom);
    const toMs = parseUtcDateTimeInput(customTo);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
      setCustomError("Informe datas válidas em UTC (fim posterior ao início).");
      return;
    }
    if (toMs - fromMs > 30 * 24 * 3_600_000) {
      setCustomError("O intervalo personalizado não pode exceder 30 dias.");
      return;
    }
    setCustomError(null);
    onSelectRange(
      "custom",
      new Date(fromMs).toISOString(),
      new Date(toMs).toISOString(),
    );
  }

  return (
    <section
      className="rio-agora-chart-panel"
      aria-label="Gráfico interativo de nível do Rio Pomba"
    >
      <div className="rio-agora-chart-toolbar">
        <div
          className="rio-agora-range-bar"
          role="group"
          aria-label="Janela temporal da série"
        >
          {RIO_AGORA_RANGE_OPTIONS.map((option) => {
            const enabled = availableSet.has(option.key);
            const active = selectedRange === option.key;
            return (
              <button
                key={option.key}
                type="button"
                className={`rio-agora-range-btn ${active ? "active" : ""}`}
                disabled={!enabled}
                aria-disabled={!enabled ? "true" : undefined}
                aria-pressed={active}
                title={
                  enabled
                    ? `Exibir janela ${option.label}`
                    : `${option.label} indisponível: arquivo histórico local não habilitado`
                }
                onClick={() => {
                  if (!enabled) return;
                  if (option.key === "custom") {
                    onSelectRange("custom");
                  } else {
                    onSelectRange(option.key);
                  }
                }}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        <div
          className="rio-agora-zoom-bar"
          role="group"
          aria-label="Controles de zoom do gráfico"
        >
          <span className="rio-agora-zoom-label">Zoom {zoomFactor}×</span>
          <button
            type="button"
            className="rio-agora-zoom-btn"
            onClick={handleZoomIn}
            disabled={zoomFactor >= 4 || model.points.length === 0}
            aria-label="Aproximar gráfico"
          >
            +
          </button>
          <button
            type="button"
            className="rio-agora-zoom-btn"
            onClick={handleZoomOut}
            disabled={zoomFactor <= 1 || model.points.length === 0}
            aria-label="Afastar gráfico"
          >
            −
          </button>
          <button
            type="button"
            className="rio-agora-zoom-btn"
            onClick={handleZoomReset}
            disabled={zoomFactor === 1}
            aria-label="Redefinir zoom"
          >
            1×
          </button>
        </div>
      </div>

      {zoomFactor > 1 && (
        <div className="rio-agora-pan-bar">
          <button
            type="button"
            className="rio-agora-zoom-btn"
            disabled={panRatio <= 0}
            onClick={() => setPanRatio((prev) => Math.max(0, prev - 0.25))}
          >
            ← Janela anterior
          </button>
          <button
            type="button"
            className="rio-agora-zoom-btn"
            disabled={panRatio >= 1}
            onClick={() => setPanRatio((prev) => Math.min(1, prev + 0.25))}
          >
            Janela seguinte →
          </button>
        </div>
      )}

      {selectedRange === "custom" && availableSet.has("custom") && (
        <form className="rio-agora-custom-form" onSubmit={handleCustomSubmit}>
          <label>
            De (UTC)
            <input
              type="datetime-local"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
            />
          </label>
          <label>
            Até (UTC)
            <input
              type="datetime-local"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
            />
          </label>
          <button type="submit" className="rio-agora-zoom-btn">
            Aplicar
          </button>
          {customError && <p className="rio-agora-range-error">{customError}</p>}
        </form>
      )}

      {hasDisabledRanges && (
        <p className="rio-agora-range-hint">
          Janelas históricas (7d, 30d e Personalizado) ficam desabilitadas sem
          arquivo histórico local autorizado e configurado.
        </p>
      )}

      {isLoadingRange && (
        <p className="rio-agora-range-hint">Consultando janela selecionada…</p>
      )}
      {rangeError && (
        <p className="rio-agora-range-error" role="alert">
          {rangeError}
        </p>
      )}

      {model.points.length === 0 ? (
        <div className="rio-agora-empty-chart">
          Sem medições válidas na janela selecionada (nenhum valor interpolado
          ou preenchido com zero).
        </div>
      ) : (
        <>
          <div className="rio-agora-svg-wrap">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="rio-agora-svg"
              role="img"
              aria-label={`Série de nível do rio na estação ${stationId} em metros (${model.points.length} medições válidas, ${model.gaps.length} lacunas preservadas)`}
            >
              <defs>
                <clipPath id={clipId}>
                  <rect x={padLeft} y={padTop} width={plotW} height={plotH} />
                </clipPath>
              </defs>

              {/* Y-axis grid and labels */}
              {yTicks.map((val) => {
                const y = toY(val);
                return (
                  <g key={`y-${val}`}>
                    <line
                      x1={padLeft}
                      x2={width - padRight}
                      y1={y}
                      y2={y}
                      stroke="#e2e8f0"
                      strokeWidth={1}
                    />
                    <text
                      x={padLeft - 6}
                      y={y + 4}
                      textAnchor="end"
                      fontSize={10}
                      fill="#475569"
                    >
                      {val.toFixed(2).replace(".", ",")} m
                    </text>
                  </g>
                );
              })}

              {/* X-axis ticks */}
              {xTicks.map((tickMs, idx) => {
                const x = toX(tickMs);
                return (
                  <g key={`x-${idx}`}>
                    <line
                      x1={x}
                      x2={x}
                      y1={padTop + plotH}
                      y2={padTop + plotH + 4}
                      stroke="#94a3b8"
                      strokeWidth={1}
                    />
                    <text
                      x={x}
                      y={height - 8}
                      textAnchor={
                        idx === 0
                          ? "start"
                          : idx === xTicks.length - 1
                            ? "end"
                            : "middle"
                      }
                      fontSize={10}
                      fill="#475569"
                    >
                      {formatAxisTick(tickMs, viewEndMs - viewStartMs, unconfirmedClock)}
                    </text>
                  </g>
                );
              })}

              <g clipPath={`url(#${clipId})`}>
                {/* Gap bands (missing values, conflicts, or >30min cadence gaps) */}
                {model.gaps.map((gap, idx) => {
                  const x1 = toX(gap.startMs);
                  const x2 = toX(gap.endMs);
                  const bandW = Math.max(x2 - x1, 4);
                  return (
                    <rect
                      key={`gap-${idx}-${gap.startMeasuredAt}`}
                      data-gap-band={gap.reason}
                      x={x1}
                      y={padTop}
                      width={bandW}
                      height={plotH}
                      fill="rgba(217, 119, 6, 0.16)"
                    >
                      <title>
                        {`Lacuna (${gap.reason}): ${formatChartTimestamp(gap.startMeasuredAt, unconfirmedClock)} → ${formatChartTimestamp(gap.endMeasuredAt, unconfirmedClock)}`}
                      </title>
                    </rect>
                  );
                })}

                {/* Conditional reference lines ONLY for same station/source/unit */}
                {referenceLines.map((line) => {
                  const y = toY(line.stageM);
                  return (
                    <g key={line.id} data-reference-line={line.id}>
                      <line
                        x1={padLeft}
                        x2={width - padRight}
                        y1={y}
                        y2={y}
                        stroke={line.color}
                        strokeDasharray="4 4"
                        strokeWidth={1.1}
                      />
                      <text
                        x={width - padRight - 4}
                        y={y - 4}
                        textAnchor="end"
                        fontSize={9.5}
                        fontWeight={700}
                        fill={line.color}
                      >
                        {line.label}
                      </text>
                    </g>
                  );
                })}

                {/* Conflict markers */}
                {model.conflictMarkers.map((conflict) => {
                  const cx = toX(conflict.epochMs);
                  return (
                    <g
                      key={`conflict-${conflict.measuredAt}`}
                      data-conflict-marker={conflict.measuredAt}
                    >
                      <line
                        x1={cx}
                        x2={cx}
                        y1={padTop}
                        y2={padTop + plotH}
                        stroke="#dc2626"
                        strokeDasharray="3 3"
                        strokeWidth={1.3}
                      />
                      <circle cx={cx} cy={padTop + 8} r={3.5} fill="#dc2626">
                        <title>
                          {`Conflito de revisão em ${formatChartTimestamp(conflict.measuredAt, unconfirmedClock)}`}
                        </title>
                      </circle>
                    </g>
                  );
                })}

                {/* Broken polyline segments (zero interpolation across gaps) */}
                {model.segments.map((segment) => {
                  if (segment.points.length === 1) {
                    const pt = segment.points[0];
                    return (
                      <circle
                        key={`seg-single-${segment.segmentIndex}`}
                        data-chart-segment={segment.segmentIndex}
                        cx={toX(pt.epochMs)}
                        cy={toY(pt.stageM)}
                        r={3}
                        fill="#1764d2"
                      />
                    );
                  }
                  const ptsAttr = segment.points
                    .map(
                      (pt) =>
                        `${toX(pt.epochMs).toFixed(1)},${toY(pt.stageM).toFixed(1)}`,
                    )
                    .join(" ");
                  return (
                    <polyline
                      key={`seg-${segment.segmentIndex}`}
                      data-chart-segment={segment.segmentIndex}
                      fill="none"
                      stroke="#1764d2"
                      strokeWidth={2}
                      points={ptsAttr}
                    />
                  );
                })}

                {/* Keyboard-focusable and pointer-interactive data points */}
                {visiblePoints.map((pt, visibleIdx) => {
                  const cx = toX(pt.epochMs);
                  const cy = toY(pt.stageM);
                  const isActive = activePoint?.index === pt.index;
                  const isRoved = rovedIndex === pt.index;
                  const label = `${formatChartTimestamp(pt.measuredAt, unconfirmedClock)}: ${levelFmt.format(pt.stageM)} m (${cmFmt.format(pt.rawStageCm)} cm originais)`;
                  return (
                    <circle
                      key={`pt-${pt.measuredAt}`}
                      ref={(el) => {
                        if (el) {
                          pointRefs.current.set(pt.index, el);
                        } else {
                          pointRefs.current.delete(pt.index);
                        }
                      }}
                      data-chart-point="true"
                      cx={cx}
                      cy={cy}
                      r={isActive ? 5 : 3.2}
                      fill={isActive ? "#0f2f5f" : "#1764d2"}
                      stroke={isActive ? "#ffffff" : "transparent"}
                      strokeWidth={isActive ? 1.8 : 0}
                      tabIndex={isRoved ? 0 : -1}
                      role="button"
                      aria-label={label}
                      onFocus={() => setActiveIndex(pt.index)}
                      onMouseEnter={() => setActiveIndex(pt.index)}
                      onClick={() => setActiveIndex(pt.index)}
                      onKeyDown={(e) => handlePointKeyDown(e, visibleIdx)}
                    />
                  );
                })}
              </g>

              {/* Plot frame border */}
              <rect
                x={padLeft}
                y={padTop}
                width={plotW}
                height={plotH}
                fill="none"
                stroke="#cbd5e1"
                strokeWidth={1}
              />
            </svg>
          </div>

          {activePoint && (
            <div className="rio-agora-tooltip" data-testid="rio-agora-tooltip">
              <strong>
                {formatChartTimestamp(activePoint.measuredAt, unconfirmedClock)}
              </strong>
              <span>
                {levelFmt.format(activePoint.stageM)} m (
                {cmFmt.format(activePoint.rawStageCm)} cm originais)
              </span>
              {activePoint.qcStatus !== undefined && (
                <small>QC {activePoint.qcStatus}</small>
              )}
            </div>
          )}

          <div className="rio-agora-chart-legend">
            <span>
              <i className="legend-line-series" aria-hidden="true" /> Série
              contínua válida (sem interpolação)
            </span>
            <span>
              <i className="legend-band-gap" aria-hidden="true" /> Lacuna /
              conflito ({model.gaps.length})
            </span>
            {referenceLines.length > 0 && (
              <span>
                Referências SGB/RHN {stationId}: 2,40 m · 2,75 m · 3,10 m
              </span>
            )}
          </div>
        </>
      )}
    </section>
  );
}
