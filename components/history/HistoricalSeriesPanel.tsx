"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { isHydroSeries, type HydroSeries } from "@/lib/hydro/seriesContract";
import {
  historyQuery,
  historyQueryPath,
  isRequestedLocalReplay,
  localStationsForEvent,
  summarizeHistorySelection,
  type LocalReplay,
} from "@/lib/history/historicalSeries";
import { displayHistoricalInstant } from "@/lib/history/normalize";
import { gaugeCaveat, type PublicHistory, type PublicHistoryEvent } from "@/lib/history/publicHistory";
import { HistoricalHydrographViewer } from "./HistoricalHydrographViewer";

type Selection = NonNullable<ReturnType<typeof summarizeHistorySelection>>;
type Result =
  | { kind: "loading" }
  | { kind: "message"; text: string }
  | { kind: "processed"; data: LocalReplay }
  | { kind: "derived"; data: HydroSeries; selection: Selection };

const levels = new Intl.NumberFormat("pt-BR", {maximumFractionDigits: 4});
const metres = (value: number | null | undefined) => value == null ? "—" : levels.format(value) + " m";
const validCount = (n: number) => n === 1 ? "1 leitura válida" : `${n} leituras válidas`;
const conflicts = (n: number) => n === 1 ? "1 conflito" : `${n} conflitos`;
const dateStyle = {
  border: "1px solid #cbd5e1", borderRadius: 8, padding: "7px 10px",
  fontSize: 13, width: "100%", minWidth: 0, minHeight: 40,
};
const responsive = { gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 155px), 1fr))" };

function SummaryReplay({ data, selection }: Readonly<{ data: HydroSeries; selection: Selection }>) {
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [utc, setUtc] = useState(false);
  const { slots, peak, minimumM, represented } = selection;
  const slot = slots[cursor];
  const reading = slot.summary;
  const last = slots.length - 1;
  const synthetic = data.sourceClassification === "synthetic";
  const interval = data.resolution === "hour" ? "hora" : "dia";
  const stamp = (epoch: number) => displayHistoricalInstant(epoch, utc);
  const zone = utc ? "UTC" : "America/Sao_Paulo";
  const axis = new Intl.DateTimeFormat("pt-BR", {
    timeZone: zone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const readout = reading?.valid
    ? `${metres(reading.minM)} a ${metres(reading.maxM)} · ${validCount(reading.valid)} de ${reading.count}`
    : "Lacuna · sem leitura válida";
  const base = minimumM ?? 0;
  const span = (peak?.maxM ?? base) - base;
  const y = (value: number) => span === 0 ? 84 : 146 - (value - base) / span * 125;
  const step = 570 / slots.length;
  const x = (index: number) => 70 + (index + 0.5) * step;
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      if (cursor + 1 >= last) setPlaying(false);
      setCursor(Math.min(last, cursor + 1));
    }, 450);
    return () => window.clearTimeout(timer);
  }, [cursor, last, playing]);

  return (
    <div className="hydrograph-viewer" data-series-classification="derived">
      <div role="note" className={`hydrograph-origin-banner ${synthetic ? "is-synthetic" : "is-local-authorized"}`}>
        <strong>{synthetic ? "Resumos de dados sintéticos · demonstração" : "Resumos derivados de observações"}</strong>
        <span className="hydrograph-origin-pill">Nível por {interval} · agregação em UTC</span>
        <span>{data.stationName} · RHN {data.stationId} · {data.attribution}</span>
      </div>
      <div className="hydrograph-summary-row" style={responsive}>
        <div>
          <span>Pico do recorte</span>
          <strong>{metres(peak?.maxM)}</strong>
          {peak?.peakAt && <small>{stamp(Date.parse(peak.peakAt))}</small>}
        </div>
        <div><span>Mínimo</span><strong>{metres(minimumM)}</strong></div>
        <div>
          <span>Intervalos com leitura</span>
          <strong>{represented} de {slots.length} {interval}{slots.length > 1 ? "s" : ""}</strong>
          <small>{validCount(selection.valid)} · {conflicts(selection.conflicts)}</small>
        </div>
      </div>
      <p className="history-section-caption">
        Cada barra vai do mínimo ao máximo em metros. Vermelho marca o pico e cinza indica intervalo sem leitura válida.
        A presença de um resumo não comprova cobertura integral.
      </p>
      <svg viewBox="0 0 650 165" role="img" className="hydrograph-svg"
        aria-label={`Faixa de nível por ${interval} · ${data.stationName} · ${data.stationId}`}>
        <text x={4} y={span === 0 ? 89 : 22} fontSize={15}>{metres(peak?.maxM)}</text>
        {span !== 0 && <text x={4} y={147} fontSize={15}>{metres(minimumM)}</text>}
        {slots.map(({ epochMs, summary }, i) => {
          const hasData = summary && summary.valid > 0 && summary.maxM !== null && summary.minM !== null;
          return (
            <line key={epochMs} x1={x(i)} x2={x(i)} strokeWidth={Math.min(20, step * .85)}
              y1={hasData ? y(summary.maxM!) - 1.5 : 20}
              y2={hasData ? y(summary.minM!) + 1.5 : 147}
              stroke={!hasData ? "#d6e1ee" : summary === peak ? "#b91c1c" : "#1764d2"}>
              <title>{stamp(epochMs)} · {hasData ? metres(summary.minM) + " – " + metres(summary.maxM) : "Sem leitura"}</title>
            </line>
          );
        })}
        <line x1={x(cursor)} x2={x(cursor)} y1="8" y2="155" stroke="#112d51" strokeWidth="2" pointerEvents="none" />
      </svg>
      <div style={{display:"flex", justifyContent:"space-between", fontSize:12, color:"#475569", flexWrap:"wrap"}}>
        <time dateTime={data.from}>{axis.format(slots[0].epochMs)}</time>
        {last > 0 && <time dateTime={new Date(slots[last].epochMs).toISOString()}>{axis.format(slots[last].epochMs)}</time>}
      </div>
      <div className="hydrograph-replay-bar">
        <input type="range" aria-label="Cursor dos resumos" min={0} max={last} value={cursor}
          aria-valuetext={`${stamp(slot.epochMs)} · ${readout}`} disabled={last === 0}
          onChange={(e) => { setPlaying(false); setCursor(Number(e.target.value)); }} />
        <div className="hydrograph-replay-buttons">
          <button className="stage-chip" type="button" disabled={last === 0}
            onClick={() => { if (cursor === last) setCursor(0); setPlaying(!playing); }}>
            {playing ? "Pausar" : "Reproduzir resumos"}
          </button>
          <button type="button" className="stage-chip" onClick={() => setUtc(!utc)}>
            {utc ? "Ver em America/Sao_Paulo" : "Ver em UTC"}
          </button>
        </div>
        <p className="hydrograph-cursor-readout" role="status">
          {stamp(slot.epochMs)} · {readout}
          {reading && ` · ${conflicts(reading.conflicts)}`}
          {reading?.maxGapMs != null && ` · Maior intervalo entre leituras válidas neste resumo de ${levels.format(reading.maxGapMs / 60_000)} min`}
        </p>
        <p className="history-section-caption">
          {zone} · O eixo e o cursor marcam o início de cada intervalo agregado em UTC.
          Sem cálculo de duração por limiar a partir de extremos. Exportação bloqueada.
          {" "}{data.summaries[0]?.version}
        </p>
      </div>
    </div>
  );
}

function PeriodSelection({ history, initial, localAvailable, side }: Readonly<{
  history: PublicHistory; initial: PublicHistoryEvent; localAvailable: boolean; side: string;
}>) {
  const [eventId, setEventId] = useState(initial.id);
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end);
  const [resolution, setResolution] = useState<HydroSeries["resolution"]>("day");
  const [local, setLocal] = useState("");
  const [result, setResult] = useState<Result>();
  const pending = useRef<AbortController | null>(null);
  const event = history.events.find((item) => item.id === eventId);
  const localStations = localAvailable && event ? localStationsForEvent(event) : [];
  const query = historyQuery(start, end, resolution);

  useEffect(() => () => pending.current?.abort(), []);

  function cancel() {
    pending.current?.abort();
    setResult(undefined);
  }

  function selectEvent(value: string) {
    cancel();
    setEventId(value);
    setLocal("");
    const selected = history.events.find((item) => item.id === value);
    if (selected) {
      setStart(selected.start);
      setEnd(selected.end);
    }
  }

  async function load() {
    cancel();
    const controller = new AbortController();
    pending.current = controller;
    const signal = controller.signal;
    const inform = (text: string) => setResult({kind: "message", text});
    setResult({ kind: "loading" });
    try {
      if (local && event) {
        const params = new URLSearchParams({ eventId, stationId: local });
        const response = await fetch("/api/history/local-series?" + params, {
          cache: "no-store", signal, headers: { "X-FloodSim-Private": "local-series" },
        });
        const data: unknown = await response.json();
        if (signal.aborted) return;
        if (response.ok && isRequestedLocalReplay(data, eventId, local)) {
          setResult({kind: "processed", data});
        } else inform("Série local ausente, bloqueada ou sem amostras verificadas suficientes.");
        return;
      }
      if (!query) return inform("Escolha de 1 a 31 dias em ordem cronológica.");
      const response = await fetch(historyQueryPath(query), { cache: "no-store", signal });
      const data: unknown = await response.json();
      if (signal.aborted) return;
      if (!isHydroSeries(data)) return inform("Não foi possível verificar o resumo solicitado.");
      if (data.status === "empty") return inform("Sem resumos para o período. A ficha documental continua disponível.");
      if (data.status === "restricted") return inform("Consulta restrita neste ambiente.");
      if (!response.ok || data.status !== "available") return inform("Resumos indisponíveis neste ambiente.");
      if (event && data.sourceClassification === "synthetic") {
        return inform("Dados sintéticos não representam este evento. Use um período personalizado para a demonstração.");
      }
      const selection = summarizeHistorySelection(data, query);
      if (!selection) return inform("Estação, intervalo ou resolução incompatível com a consulta.");
      setResult({kind: "derived", data, selection});
    } catch {
      if (!signal.aborted) inform("Falha ao consultar o armazenamento. O catálogo permanece disponível.");
    }
  }

  return (
    <section className="history-compare-event-card" aria-label={"Série " + side} style={{minWidth: 0, overflowWrap: "anywhere"}}>
      <h4>Série {side}</h4>
      <div className="history-compare-selectors" style={{gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 226px), 1fr))", marginBottom: 4}}>
        <label className="history-filter-field">
          <span className="history-filter-label">Intervalo documental</span>
          <select title={event?.title ?? "Período personalizado"} value={eventId} onChange={(e) => selectEvent(e.target.value)}>
            <option value="">Período personalizado</option>
            {history.events.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>
        <label className="history-filter-field">
          <span className="history-filter-label">Fonte e estação</span>
          <select value={local} onChange={(e) => { cancel(); setLocal(e.target.value); }}>
            <option value="">ANA · Pádua II · 58790002</option>
            {localStations.map(({ stationId }) => (
              <option key={stationId} value={stationId}>
                Acervo local · {stationId} · {history.stations.find((s) => s.id === stationId)?.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!local && (
        <div className="history-compare-selectors" style={responsive}>
          <label className="history-filter-field">
            <span className="history-filter-label">Resolução do nível</span>
            <select value={resolution} onChange={(e) => { cancel(); setResolution(e.target.value === "hour" ? "hour" : "day"); }}>
              <option value="day">Diária</option>
              <option value="hour">Horária</option>
            </select>
          </label>
          <label className="history-filter-field">
            <span className="history-filter-label">Primeiro dia UTC</span>
            <input type="date" style={dateStyle} value={start} onChange={(e) => { selectEvent(""); setStart(e.target.value); }} />
          </label>
          <label className="history-filter-field">
            <span className="history-filter-label">Último dia UTC</span>
            <input type="date" style={dateStyle} value={end} onChange={(e) => { selectEvent(""); setEnd(e.target.value); }} />
          </label>
        </div>
      )}
      {local ? <p className="history-section-caption">Janela do acervo processado. Use os controles do replay para selecionar o recorte.</p>
        : !query && <p role="status">Escolha de 1 a 31 dias em ordem cronológica.</p>}
      <button type="button" className="secondary-action-btn" disabled={(!local && !query) || result?.kind === "loading"} onClick={load}>
        {result?.kind === "loading" ? "Consultando…" : local ? "Carregar série local autorizada" : "Consultar resumos"}
      </button>
      {result?.kind === "message" && <p className="history-obs-note" role="status">{result.text}</p>}
      {result?.kind === "derived" && <SummaryReplay data={result.data} selection={result.selection} />}
      {result?.kind === "processed" && event && (
        <HistoricalHydrographViewer hydrograph={result.data.hydrograph}
          exportProvenance={{
            datasetId: eventId, title: event.title, stationId: result.data.stationId,
            stationName: history.stations.find((s) => s.id === local)?.name ?? result.data.hydrograph.stationName,
            source: "ANA — Agência Nacional de Águas e Saneamento Básico / HidroWeb",
            classification: "processed", authorizationStatus: "blocked_authorization",
            unit: result.data.hydrograph.nativeStageUnit, timezone: "UTC", sourceOffset: "UTC",
            crosswalkValidated: false, datumContinuityVerified: false,
            sourceSha256: result.data.sourceSha256, limitations: [gaugeCaveat],
          }} />
      )}
    </section>
  );
}

export function HistoricalSeriesPanel({ history, explore, localAvailable }: Readonly<{
  history: PublicHistory; explore?: {id: string; revision: number}; localAvailable: boolean;
}>) {
  const [compare, setCompare] = useState(false);
  const panel = useRef<HTMLDetailsElement>(null);
  const heading = useRef<HTMLElement>(null);
  const initial = useMemo(() =>
    history.events.find(({ id }) => id === (explore?.id ?? history.defaults?.event)) ?? history.events[0],
    [history, explore]);
  useEffect(() => {
    if (!explore || !panel.current) return;
    panel.current.open = true;
    heading.current?.focus();
    heading.current?.scrollIntoView({ block: "center" });
  }, [explore]);

  return (
    <details className="card history-comparison-card" ref={panel}>
      <summary ref={heading} style={{cursor: "pointer", fontWeight: 700}}>Séries por período e comparação instrumental</summary>
      <p className="history-section-caption">
        Use as datas do catálogo como sugestão ou escolha até 31 dias UTC. A consulta lê somente os registros
        armazenados e autorizados. A série privada do INEA tem consulta própria no ambiente local.
      </p>
      <p className="history-section-caption">
        {gaugeCaveat} Os gráficos têm escalas independentes. Compare o tempo, a cobertura e as variações de cada recorte.
        Trechos sem leitura ou com sinal constante suspeito exigem revisão da qualidade antes de comparar eventos.
      </p>
      <button type="button" className="stage-chip" aria-pressed={compare} onClick={() => setCompare(!compare)}>
        {compare ? "Fechar segunda série" : "Comparar outro recorte"}
      </button>
      <div className="history-compare-grid" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,420px),1fr))", marginTop: 12 }}>
        <PeriodSelection side="A" key={explore?.revision ?? 0} history={history} initial={initial} localAvailable={localAvailable} />
        {compare && <PeriodSelection side="B" history={history} initial={initial} localAvailable={localAvailable} />}
      </div>
    </details>
  );
}
