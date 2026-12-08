import { useState } from "react";
import { gaugeCaveat, historyStatusLabels, type PublicHistory } from "@/lib/history/publicHistory";
import { downloadHistoryMarkdown, formatPublicComparison } from "@/lib/history/publicHistoryDownload";

export function EventComparisonPanel({ events, stations, defaults }: PublicHistory) {
  const [stationId, setStationId] = useState(stations[0]?.id ?? "");
  const [eventAId, setEventAId] = useState(defaults?.comparison[0] ?? events[0]?.id ?? "");
  const [eventBId, setEventBId] = useState(defaults?.comparison[1] ?? events[1]?.id ?? "");
  const station = stations.find(({ id }) => id === stationId);
  const eventA = events.find(({ id }) => id === eventAId);
  const eventB = events.find(({ id }) => id === eventBId);
  const statusA = eventA?.stations.find((item) => item.stationId === stationId)?.status;
  const statusB = eventB?.stations.find((item) => item.stationId === stationId)?.status;
  const comparisonAvailable = station && eventA && eventB && eventA !== eventB && statusA && statusB;
  const options = events.map(({ id, title }) => <option key={id} value={id}>{title}</option>);

  return (
    <article className="card history-comparison-card" aria-labelledby="history-comparison-title">
      <h3 id="history-comparison-title">Comparação documental na mesma estação</h3>
      <div className="history-compare-selectors">
        <label className="history-filter-field" htmlFor="hist-cmp-station">
          Estação hidrológica de referência
          <select id="hist-cmp-station" value={stationId} onChange={(e) => setStationId(e.target.value)}>
            {stations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <label className="history-filter-field" htmlFor="hist-cmp-event-a">
          Evento base (A)
          <select id="hist-cmp-event-a" value={eventAId} onChange={(e) => setEventAId(e.target.value)}>{options}</select>
        </label>
        <label className="history-filter-field" htmlFor="hist-cmp-event-b">
          Evento comparado (B)
          <select id="hist-cmp-event-b" value={eventBId} onChange={(e) => setEventBId(e.target.value)}>{options}</select>
        </label>
      </div>
      {comparisonAvailable ? (
        <>
          <p>{station.gauge} · {gaugeCaveat}</p>
          <ul>
            <li>{eventA.title} · {historyStatusLabels[statusA]}</li>
            <li>{eventB.title} · {historyStatusLabels[statusB]}</li>
          </ul>
          <button type="button" className="secondary-action-btn" onClick={() => {
            const ids = [eventA.id, eventB.id].sort((a, b) => a.localeCompare(b)).join("-");
            downloadHistoryMarkdown(`comparacao-historica-${station.id}-${ids}.md`, formatPublicComparison(eventA, eventB, station));
          }}>
            Baixar comparação documental (Markdown)
          </button>
        </>
      ) : <p role="status">Selecione dois eventos distintos com registro para a mesma estação.</p>}
    </article>
  );
}
