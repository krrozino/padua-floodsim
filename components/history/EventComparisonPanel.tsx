"use client";

import { useState } from "react";
import {
  formatCivilDateRangePtBr,
  gaugeCaveat,
  historyClassificationLabels,
  historyStatusLabels,
  type PublicHistory,
} from "@/lib/history/publicHistory";
import {
  downloadHistoryMarkdown,
  formatPublicComparison,
} from "@/lib/history/publicHistoryDownload";

export function EventComparisonPanel({
  events,
  stations,
  defaults,
}: PublicHistory) {
  const [stationId, setStationId] = useState(stations[0]?.id ?? "");
  const [eventAId, setEventAId] = useState(
    defaults?.comparison[0] ?? events[0]?.id ?? "",
  );
  const [eventBId, setEventBId] = useState(
    defaults?.comparison[1] ?? events[1]?.id ?? "",
  );

  const station = stations.find(({ id }) => id === stationId);
  const eventA = events.find(({ id }) => id === eventAId);
  const eventB = events.find(({ id }) => id === eventBId);
  const obsA = eventA?.stations.find((item) => item.stationId === stationId);
  const obsB = eventB?.stations.find((item) => item.stationId === stationId);
  const statusA = obsA?.status;
  const statusB = obsB?.status;
  const comparisonAvailable = Boolean(
    station && eventA && eventB && eventA !== eventB && statusA && statusB,
  );
  const options = events.map(({ id, title }) => (
    <option key={id} value={id}>
      {title}
    </option>
  ));

  let blockReason =
    "Selecione dois eventos distintos com registro para a mesma estação.";
  if (eventA && eventB && eventA.id === eventB.id) {
    blockReason =
      "Selecione dois eventos distintos com registro para a mesma estação (atualmente Evento A e Evento B apontam para o mesmo registro).";
  } else if (station && eventA && eventB && (!statusA || !statusB)) {
    const missingNames = [
      !statusA ? eventA.title : null,
      !statusB ? eventB.title : null,
    ]
      .filter(Boolean)
      .join(" e ");
    blockReason = `Selecione dois eventos distintos com registro para a mesma estação. Sem vínculo catalogado em ${station.name} para: ${missingNames}.`;
  }

  return (
    <article
      className="card history-comparison-card"
      aria-labelledby="history-comparison-title"
    >
      <header className="history-comparison-header">
        <div>
          <span className="history-eyebrow">Comparação independente da seleção</span>
          <h3 id="history-comparison-title">
            Comparação documental na mesma estação
          </h3>
          <p className="history-section-caption">
            Confronta a procedência, o status documental e as ressalvas de dois
            eventos na mesma estação, sem calcular diferenças numéricas de cota
            entre referenciais não confirmados.
          </p>
        </div>
      </header>

      <div className="history-compare-selectors">
        <label className="history-filter-field" htmlFor="hist-cmp-station">
          <span className="history-filter-label">
            Estação hidrológica de referência
          </span>
          <select
            id="hist-cmp-station"
            value={stationId}
            onChange={(e) => setStationId(e.target.value)}
          >
            {stations.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="history-filter-field" htmlFor="hist-cmp-event-a">
          <span className="history-filter-label">Evento base (A)</span>
          <select
            id="hist-cmp-event-a"
            value={eventAId}
            onChange={(e) => setEventAId(e.target.value)}
          >
            {options}
          </select>
        </label>
        <label className="history-filter-field" htmlFor="hist-cmp-event-b">
          <span className="history-filter-label">Evento comparado (B)</span>
          <select
            id="hist-cmp-event-b"
            value={eventBId}
            onChange={(e) => setEventBId(e.target.value)}
          >
            {options}
          </select>
        </label>
      </div>

      {comparisonAvailable && station && eventA && eventB && statusA && statusB ? (
        <>
          <div className="history-compare-ref-row">
            <div className="history-compare-ref">
              <strong>{station.name}</strong> · {station.gauge}
              <p>{gaugeCaveat} Diferenças numéricas de nível não são calculadas nesta visão documental.</p>
            </div>
            <span className="history-status-tag history-status-tag--doc">
              Comparação documental · crosswalkValidated: false
            </span>
          </div>

          <div className="history-compare-grid">
            {(
              [
                { roleLabel: "Evento base (A)", event: eventA, status: statusA },
                { roleLabel: "Evento comparado (B)", event: eventB, status: statusB },
              ] as const
            ).map(({ roleLabel, event, status }) => {
              const isUrban =
                event.classification === "documented_urban_flood";
              return (
                <section key={roleLabel} className="history-compare-event-card">
                  <div className="history-card-top">
                    <span className="history-compare-role">{roleLabel}</span>
                    <span
                      className={`history-class-badge ${
                        isUrban ? "urban-flood" : "hydro-pulse"
                      }`}
                    >
                      <span className="history-class-glyph" aria-hidden="true" />
                      {historyClassificationLabels[event.classification]}
                    </span>
                  </div>
                  <h4>{event.title}</h4>
                  <p className="history-compare-meta">
                    <code>{event.id}</code> ·{" "}
                    {formatCivilDateRangePtBr(event.start, event.end)}
                  </p>
                  <dl className="history-compare-dl">
                    <div>
                      <dt>Status na estação</dt>
                      <dd>{historyStatusLabels[status]}</dd>
                    </div>
                    <div>
                      <dt>Referências públicas</dt>
                      <dd>
                        {event.references.length > 0
                          ? event.references
                              .map(({ label }) => label)
                              .join(" · ")
                          : "Sem referência pública vinculada"}
                      </dd>
                    </div>
                  </dl>
                  {event.gapNote && event.gapNote.stationId === station.id && (
                    <p className="history-compare-gap-note">
                      <strong>Ressalva:</strong> {event.gapNote.text}
                    </p>
                  )}
                </section>
              );
            })}
          </div>

          <div className="history-compare-export-bar">
            <p className="history-section-caption">
              O arquivo Markdown inclui a identificação dos dois eventos, a
              estação selecionada, a ressalva de continuidade do zero e as
              referências verificadas.
            </p>
            <button
              type="button"
              className="secondary-action-btn"
              onClick={() => {
                const ids = [eventA.id, eventB.id]
                  .sort((a, b) => a.localeCompare(b))
                  .join("-");
                downloadHistoryMarkdown(
                  `comparacao-historica-${station.id}-${ids}.md`,
                  formatPublicComparison(eventA, eventB, station),
                );
              }}
            >
              Baixar comparação documental (Markdown)
            </button>
          </div>
        </>
      ) : (
        <div className="history-blocked-notice" role="status">
          <strong>Comparação indisponível para a combinação atual:</strong>{" "}
          {blockReason}
        </div>
      )}
    </article>
  );
}
