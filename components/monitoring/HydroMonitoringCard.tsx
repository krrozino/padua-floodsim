"use client";

import {
  ANA_ATTRIBUTION,
  ANA_DISPLAY_ZONE,
  ANA_STATION_ID,
  ANA_STATION_NAME,
  ANA_UNCONFIRMED_OFFSET,
} from "@/lib/hydro/anaContract";
import { DIRECTION_LABELS } from "@/lib/hydro/monitoringState";
import { computeLiveMetrics } from "@/lib/hydro/liveMetrics";
import { HYDRO_STATIONS } from "@/lib/hydro/stations";
import type { HydroMonitoringState } from "@/lib/hydro/useHydroMonitoring";
import styles from "./RioAgora.module.css";

const inea = HYDRO_STATIONS.find(station => station.id === "inea-213042120");
const clock = new Intl.DateTimeFormat("pt-BR", {
  timeZone: ANA_DISPLAY_ZONE,
  day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const level = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 2, maximumFractionDigits: 4,
});
const variation = new Intl.NumberFormat("pt-BR", {
  maximumFractionDigits: 2, signDisplay: "exceptZero",
});

function shortDate(iso?: string | null) {
  return iso ? clock.format(new Date(iso)) : "—";
}

export function StationSelector({
  monitoring,
  selected,
  onSelect,
}: {
  monitoring: HydroMonitoringState;
  selected: "ana" | "inea";
  onSelect: (station: "ana" | "inea") => void;
}) {
  const { reading, problem, checkedAt, ageMinutes } = monitoring;
  const snapshot = reading?.snapshot;
  const latest = snapshot?.rows.find(row => row.stageM !== null && !row.conflict);
  const synthetic = reading?.classification === "synthetic";
  const unknownTime = snapshot?.sourceOffset === ANA_UNCONFIRMED_OFFSET;
  const metrics = computeLiveMetrics(snapshot ?? null);
  const delta = metrics.deltasCm["1h"];
  const status = reading?.status === "stale" ? "Desatualizado"
    : problem === "disabled" ? "Acesso desativado"
    : problem === "invalid" ? "Resposta inválida"
    : problem === "empty" ? "Sem dados no período"
    : problem === "unavailable" ? "Indisponível"
    : !snapshot ? "Consultando…"
    : unknownTime ? "Consulta recente" : "Atualizado";

  return (
    <div className={styles.selection}>
      <div className={styles.bar}>
        <strong>Selecione uma estação para análise</strong>
        <span>Última verificação do aplicativo · {shortDate(checkedAt)}</span>
      </div>
      <div className={styles.stations} role="group" aria-label="Estação em análise">
        <button
          type="button"
          className={styles.station}
          aria-pressed={selected === "ana"}
          aria-controls="monitoring-section-card"
          onClick={() => onSelect("ana")}
        >
          <span className={styles.bar}>
            <strong>ANA · {ANA_STATION_ID}</strong>
            <span className={`hydro-status-pill ${reading?.status ?? ""}`}>
              <i aria-hidden="true" />{synthetic && "Demonstração sintética · "}{status}
            </span>
          </span>
          <strong className={styles.name}>{ANA_STATION_NAME}</strong>
          <span className={styles.headline}>
            <b>{latest?.stageM != null ? `${level.format(latest.stageM)} m` : "—"}</b>
            <span>
              {latest ? `Tendência · ${DIRECTION_LABELS[metrics.direction]}` : "Sem leitura disponível"}
              {delta !== null && ` · ${variation.format(delta)} cm em 1 h`}
            </span>
          </span>
          <span>{synthetic ? "Medição simulada" : "Medição"} · {unknownTime && latest
            ? latest.measuredAt.replace("T", " ").slice(0, 16) + " (fonte)"
            : shortDate(latest?.measuredAt)}{ageMinutes !== null && ` · há ${ageMinutes} min`}</span>
          <span>{synthetic ? "Geração" : "Consulta à fonte"} · {shortDate(snapshot?.retrievedAt)}
            {metrics.coveragePercent !== null && ` · Cobertura em 24 h de ${metrics.coveragePercent.toLocaleString("pt-BR")}%`}
          </span>
          <span className={styles.note}>{ANA_ATTRIBUTION}</span>
        </button>
        <button
          type="button"
          className={styles.station}
          aria-pressed={selected === "inea"}
          aria-controls="monitoring-section-card"
          onClick={() => onSelect("inea")}
        >
          <span className={styles.bar}>
            <strong>INEA · 213042120</strong>
            <span className="hydro-status-pill">Aguardando autorização</span>
          </span>
          <strong className={styles.name}>Santo Antônio de Pádua</strong>
          <span className={styles.headline}><b>—</b><span>Sem leitura disponível</span></span>
          <span>Coleta automática desativada. Sem consulta recente no FloodSim.</span>
          <span>Variação e tendência indisponíveis.</span>
          <span className={styles.note}>INEA · Sistema de Alerta de Cheias</span>
        </button>
      </div>
      <p className={styles.note}>
        Cada estação usa sua própria régua. A equivalência entre as cotas não foi validada.
        As leituras não alteram os cenários SGB.
      </p>
    </div>
  );
}

/** The archive and the telemetry feed have separate disclosure rights. */
export function HydroMonitoringCard() {
  return (
    <article id="monitoring-section-card" className="card realtime" aria-labelledby="inea-title">
      <div className="card-heading"><strong>Rio Agora · INEA 213042120</strong></div>
      <h2 id="inea-title">Santo Antônio de Pádua</h2>
      <p className="section-lead">
        Aguardando autorização para coleta recorrente e exibição das medições.
        O acervo de pesquisa tem condições de uso próprias.
      </p>
      <p className="section-lead">
        Sem série autorizada para calcular cobertura, pico, variação, tendência ou chuva.
        O zero desta régua e sua relação com as outras estações permanecem em estudo.
      </p>
      {inea?.officialUrl && (
        <a className="source-link" href={inea.officialUrl} target="_blank" rel="noreferrer">
          Consultar a estação no portal do INEA ↗
        </a>
      )}
    </article>
  );
}
