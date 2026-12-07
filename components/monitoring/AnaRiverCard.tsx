"use client";

import { useEffect, useState, type RefObject } from "react";
import {
  ANA_DISPLAY_ZONE,
  ANA_POLL_MS,
  ANA_SOURCE,
  ANA_STATION_ID,
  ANA_STATION_NAME,
  isAnaReading,
  type AnaReading,
} from "@/lib/hydro/anaContract";

const day = new Intl.DateTimeFormat("pt-BR", { timeZone: ANA_DISPLAY_ZONE, dateStyle: "short" });
const hour = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE, timeStyle: "short", hourCycle: "h23",
});
const level = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function ReadingTime({ value }: { value: string | undefined }) {
  return value ? <time dateTime={value}>{day.format(new Date(value))} às {hour.format(new Date(value))}</time> : "—";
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
  const labels = {
    loading: "Consultando…",
    fresh: "Atualizado",
    stale: "Desatualizado",
    unavailable: "Indisponível",
  };
  const snapshot = reading?.snapshot;
  const latest = snapshot?.rows.find((row) => row.stageM !== null);
  const synthetic = reading?.classification === "synthetic";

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
        {synthetic ? `Formato ${ANA_SOURCE}` : ANA_SOURCE} · Estação {ANA_STATION_ID} · Horário de Brasília ({ANA_DISPLAY_ZONE})
      </p>
      <div className="river-grid">
        <div>
          <span>Última cota válida</span>
          <strong>{latest?.stageM != null ? `${level.format(latest.stageM)} m` : "—"}</strong>
        </div>
        <div>
          <span>Horário da medição</span>
          <strong><ReadingTime value={latest?.measuredAt} /></strong>
        </div>
        <div>
          <span>{synthetic ? "Horário da geração" : "Última consulta à fonte"}</span>
          <strong><ReadingTime value={snapshot?.retrievedAt} /></strong>
        </div>
      </div>
      {status === "stale" && <p className="hydro-condition-alert stale">A medição ou a consulta está atrasada.</p>}
      {status === "unavailable" && <p className="hydro-condition-alert unavailable">Sem leitura recente disponível.</p>}
      {snapshot && snapshot.rows.length > 0 && (
        <div className="ana-stage-table" role="region" aria-label="Cotas das últimas 24 horas" tabIndex={0}>
          <table>
            <caption>Cotas das últimas 24 horas</caption>
            <thead><tr><th scope="col">Data</th><th scope="col">Hora</th><th scope="col">Nível (m)</th></tr></thead>
            <tbody>
              {snapshot.rows.map(({ measuredAt, stageM }) => {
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
        O painel consulta a série a cada 5 minutos.
        {showMapContext && " O mapa SGB mantém sua seleção independente."}
      </small>
    </article>
  );
}
