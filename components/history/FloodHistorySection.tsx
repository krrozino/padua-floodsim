"use client";

import { useState } from "react";
import { EventComparisonPanel } from "./EventComparisonPanel";
import { EventDetailPanel } from "./EventDetailPanel";
import type { PublicHistory } from "@/lib/history/publicHistory";

export function FloodHistorySection({ history, onGoToMap, replay, privateArchive, synthetic = false }: {
  history: PublicHistory;
  onGoToMap?: () => void;
  replay: React.ReactNode;
  privateArchive?: React.ReactNode;
  synthetic?: boolean;
}) {
  const { events, stations } = history;
  const [year, setYear] = useState("");
  const [station, setStation] = useState("");
  const [classification, setClassification] = useState("");
  const [sort, setSort] = useState("newest_first");
  const [eventId, setEventId] = useState(history.defaults?.event ?? "");
  const years = [...new Set(events.map(({ start }) => start.slice(0, 4)))].sort((a, b) => a.localeCompare(b));
  const filtered = events
    .filter((event) =>
      (!year || event.start.slice(0, 4) === year) &&
      (!station || event.stations.some(({ stationId, hasVerifiedMeasurement }) => stationId === station && hasVerifiedMeasurement)) &&
      (!classification || event.classification === classification),
    )
    .sort((a, b) => sort === "oldest_first" ? a.start.localeCompare(b.start) : b.start.localeCompare(a.start));
  const selected = filtered.find(({ id }) => id === eventId) ?? filtered[0];
  const classes = [
    ["documented_urban_flood", "Inundação urbana documentada"],
    ["elevated_hydrological_event", "Evento hidrológico elevado"],
  ];

  return (
    <section className="content-page history-page" aria-labelledby="history-page-title">
      <div className="content-container">
        <header className="page-header">
          <div>
            <h2 id="history-page-title">Histórico hidrológico e acervo de enchentes</h2>
            <p>{synthetic
              ? "Eventos e estações fictícios para testar filtros, comparação e fichas."
              : "Eventos catalogados do Rio Pomba em Santo Antônio de Pádua (RJ), com referências e ressalvas por estação."}</p>
          </div>
          {onGoToMap && <button type="button" className="secondary-action-btn" onClick={onGoToMap}>Voltar ao mapa</button>}
        </header>
        <p className="official-notice-banner" role="note">
          {synthetic ? "Demonstração com dados fictícios. Consulte os órgãos oficiais para alertas e orientações."
            : "As réguas RHN e INEA têm referências independentes. Consulte os órgãos oficiais para alertas e orientações."}
        </p>
        <section className="card history-filters-card" aria-label="Filtros da linha do tempo histórica">
          <div className="history-filters-grid">
            <label className="history-filter-field" htmlFor="history-filter-year">
              Filtrar por ano
              <select id="history-filter-year" value={year} onChange={(e) => setYear(e.target.value)}>
                <option value="">Todos os anos</option>
                {years.map((value) => <option key={value}>{value}</option>)}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-station">
              Estação com medição verificada
              <select id="history-filter-station" value={station} onChange={(e) => setStation(e.target.value)}>
                <option value="">Todas as estações</option>
                {stations.filter(({ id }) => events.some((event) => event.stations.some(({ stationId, hasVerifiedMeasurement }) => stationId === id && hasVerifiedMeasurement)))
                  .map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-class">
              Classificação documental
              <select id="history-filter-class" value={classification} onChange={(e) => setClassification(e.target.value)}>
                <option value="">Todos os registros</option>
                {classes.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-sort">
              Ordenação temporal
              <select id="history-filter-sort" value={sort} onChange={(e) => setSort(e.target.value)}>
                <option value="newest_first">Mais recentes primeiro</option>
                <option value="oldest_first">Cronológica</option>
              </select>
            </label>
          </div>
          <output aria-live="polite">Exibindo {filtered.length} de {events.length} eventos catalogados.</output>
          {(year || station || classification || sort !== "newest_first") && (
            <button type="button" className="location-inline-btn" onClick={() => {
              setYear("");
              setStation("");
              setClassification("");
              setSort("newest_first");
              setEventId(history.defaults?.event ?? "");
            }}>Limpar filtros</button>
          )}
        </section>
        {selected ? (
          <div className="history-master-detail">
            <div className="history-timeline-column">
              <ol className="history-timeline-list">
                {filtered.map((event) => (
                  <li className="history-timeline-item" key={event.id}>
                    <button className={`history-event-card ${selected.id === event.id ? "selected" : ""}`}
                      type="button" aria-pressed={selected.id === event.id} onClick={() => setEventId(event.id)}>
                      <strong>{event.title}</strong>
                      <span className="history-card-dates">{event.start} a {event.end} · {event.id}</span>
                    </button>
                  </li>
                ))}
              </ol>
            </div>
            <div className="history-detail-column"><EventDetailPanel event={selected} stations={stations} /></div>
          </div>
        ) : <p>Nenhum evento encontrado para os filtros selecionados.</p>}
        <EventComparisonPanel {...history} />
        {replay}
        {privateArchive}
        {stations.some(({ reference }) => reference) && <article className="card history-stations-audit-card">
          <h3>Referências institucionais das estações</h3>
          <ul>
            {stations.map(({ id, name, gauge, reference }) => (
              reference && <li key={id}><a className="source-link" href={reference.url}>{name}</a> · {gauge}</li>
            ))}
          </ul>
        </article>}
      </div>
    </section>
  );
}
