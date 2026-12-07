import {
  gaugeCaveat, historyStatusLabels,
  type PublicHistoryEvent, type PublicStation,
} from "@/lib/history/publicHistory";
import { downloadHistoryMarkdown, formatPublicEventSheet } from "@/lib/history/publicHistoryDownload";

export function EventDetailPanel({ event, stations }: {
  event: PublicHistoryEvent;
  stations: readonly PublicStation[];
}) {
  return (
    <article className="card history-detail-panel">
      <h3>{event.title}</h3>
      <p><code>{event.id}</code> · {event.start} a {event.end}</p>
      {event.documentaryStages && (
        <p>
          Divergência documental na régua RHN 58790002.
          {event.documentaryStages.map(({ label, url, stageCm }) => (
            <span key={url}> <a className="source-link" href={url}>{label}</a> registra {stageCm} cm.</span>
          ))}
        </p>
      )}
      {event.gapNote && <p>{event.gapNote.text}</p>}
      <div className="table-scroll">
        <table className="stages-table" aria-label="Cobertura e qualidade por estação">
          <thead><tr><th>Estação e régua</th><th>Cobertura</th><th>Qualidade e lacunas</th></tr></thead>
          <tbody>
            {event.stations.map(({ stationId, status }) => {
              const station = stations.find(({ id }) => id === stationId);
              if (!station) return null;
              return (
                <tr key={stationId}>
                  <th scope="row">{station.name} · {station.gauge}</th>
                  <td>Cobertura do evento não publicada</td>
                  <td>{historyStatusLabels[status]}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="history-blocked-notice">
        <strong>Associação histórica ao mapa bloqueada:</strong> {gaugeCaveat}
      </p>
      <p>Séries contínuas e replay interativo indisponíveis para eventos reais.</p>
      {event.references.length > 0 && (
        <ul>
          {event.references.map(({ id, label, url }) => (
            <li key={id}><a className="source-link" href={url}>{label}</a></li>
          ))}
        </ul>
      )}
      <button type="button" className="secondary-action-btn"
        onClick={() => downloadHistoryMarkdown(`procedencia-${event.id}.md`, formatPublicEventSheet(event, stations))}
      >
        Baixar ficha de procedência (Markdown)
      </button>
    </article>
  );
}
