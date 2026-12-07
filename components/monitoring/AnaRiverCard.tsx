"use client";

import { useEffect, useState, type RefObject } from "react";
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

const day = new Intl.DateTimeFormat("pt-BR", { timeZone: ANA_DISPLAY_ZONE, dateStyle: "short" });
const hour = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE, timeStyle: "short", hourCycle: "h23",
});
const utcDay = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", dateStyle: "short" });
const utcHour = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "UTC", timeStyle: "short", hourCycle: "h23",
});
const level = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function UtcTime({ value }: { value: string | undefined }) {
  if (!value) return "—";
  const parsed = new Date(value);
  return <time dateTime={value}>{utcDay.format(parsed)} às {utcHour.format(parsed)} UTC</time>;
}

function formatSourceClock(value: string): { dateLabel: string; hourLabel: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) return { dateLabel: value, hourLabel: value };
  return { dateLabel: `${match[3]}/${match[2]}/${match[1]}`, hourLabel: `${match[4]}:${match[5]}` };
}

function ReadingTime({ value, unconfirmed }: { value: string | undefined; unconfirmed: boolean }) {
  if (!value) return "—";
  if (unconfirmed) {
    const { dateLabel, hourLabel } = formatSourceClock(value);
    return <time dateTime={value}>{dateLabel} às {hourLabel} (fonte)</time>;
  }
  const parsed = new Date(value);
  return <time dateTime={value}>{day.format(parsed)} às {hour.format(parsed)}</time>;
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
  const [connectionLost, setConnectionLost] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const response = await fetch(`/api/hydro/observations?provider=ana&station=${ANA_STATION_ID}`, {
          cache: "no-store", signal,
        });
        if (response.status !== 200 && response.status !== 503) throw new Error("Snapshot HTTP");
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
        if (!controller.signal.aborted) timer = setTimeout(load, ANA_POLL_MS);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  const status = reading?.status ?? (connectionLost ? "unavailable" : "loading");
  const snapshot = reading?.snapshot;
  const latest = snapshot?.rows.find((row) => row.stageM !== null);
  const synthetic = reading?.classification === "synthetic";
  const unconfirmedClock = snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET;
  const labels = {
    loading: "Consultando…",
    fresh: unconfirmedClock ? "Consulta recente" : "Atualizado",
    stale: "Desatualizado",
    unavailable: "Indisponível",
  };

  return (
    <article ref={cardRef} id={id} tabIndex={-1} className="card realtime"
      aria-labelledby={`${id}-title`}
      data-classification={synthetic ? "mock" : latest ? "observed" : undefined}>
      <div className="card-heading hydro-heading">
        <div>
          <strong id={`${id}-title`}>Rio Agora</strong>
          <div className="hydro-tag-row">
            {synthetic && <span className="data-origin-badge">Demonstração com dados sintéticos</span>}
            <span className={`hydro-status-pill ${status}`} role="status">
              <i aria-hidden="true" /> {labels[status]}
            </span>
          </div>
        </div>
      </div>

      <h2 className="hydro-station-title">{ANA_STATION_NAME}</h2>
      <p className="hydro-station-meta">
        {synthetic ? `Formato ${ANA_SOURCE}` : ANA_SOURCE} · Estação {ANA_STATION_ID} ·{" "}
        {unconfirmedClock ? "Relógio da fonte (fuso não confirmado)" : `Horário de Brasília (${ANA_DISPLAY_ZONE})`}
      </p>
      <div className="river-grid">
        <div>
          <span>Última cota válida</span>
          <strong>{latest?.stageM != null ? `${level.format(latest.stageM)} m` : "—"}</strong>
        </div>
        <div>
          <span>Horário da medição</span>
          <strong><ReadingTime value={latest?.measuredAt} unconfirmed={unconfirmedClock} /></strong>
        </div>
        <div>
          <span>{synthetic ? "Horário da geração" : "Última consulta à fonte (UTC)"}</span>
          <strong><UtcTime value={snapshot?.retrievedAt} /></strong>
        </div>
      </div>
      {status === "stale" && <p className="hydro-condition-alert stale">
        {unconfirmedClock ? "A consulta está atrasada." : "A medição ou a consulta está atrasada."}
      </p>}
      {status === "unavailable" && <p className="hydro-condition-alert unavailable">Sem leitura recente disponível.</p>}
      {snapshot && snapshot.rows.length > 0 && (
        <div className="ana-stage-table" role="region" aria-label="Cotas das últimas 24 horas" tabIndex={0}>
          <table>
            <caption>Cotas das últimas 24 horas</caption>
            <thead><tr><th scope="col">Data</th><th scope="col">Hora</th><th scope="col">Nível (m)</th></tr></thead>
            <tbody>
              {snapshot.rows.map(({ measuredAt, stageM }) => {
                if (unconfirmedClock) {
                  const { dateLabel, hourLabel } = formatSourceClock(measuredAt);
                  return <tr key={measuredAt}>
                    <td>{dateLabel}</td>
                    <td><time dateTime={measuredAt}>{hourLabel}</time></td>
                    <td>{stageM === null ? "Sem cota válida" : level.format(stageM)}</td>
                  </tr>;
                }
                const date = new Date(measuredAt);
                return <tr key={measuredAt}>
                  <td>{day.format(date)}</td>
                  <td><time dateTime={measuredAt}>{hour.format(date)}</time></td>
                  <td>{stageM === null ? "Sem cota válida" : level.format(stageM)}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>
      )}
      <small>
        {synthetic ? "Horários de medição simulados. " : ""}
        {unconfirmedClock && "Com o fuso da fonte ainda em confirmação, a idade da medição é desconhecida. "}
        O painel consulta a série a cada 5 minutos.
        {showMapContext && " O mapa SGB mantém sua seleção independente."}
      </small>
    </article>
  );
}
