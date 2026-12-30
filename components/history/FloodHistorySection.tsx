"use client";

import { useRef, useState } from "react";
import { EventComparisonPanel } from "./EventComparisonPanel";
import { EventDetailPanel } from "./EventDetailPanel";
import { HistoricalSeriesPanel } from "./HistoricalSeriesPanel";
import {
  formatCivilDateRangePtBr,
  historyClassificationLabels,
  historyStatusLabels,
  matchesPublicEventSearch,
  summarizePublicHistory,
  type PublicHistory,
} from "@/lib/history/publicHistory";

export function FloodHistorySection({
  history,
  onGoToMap,
  replay,
  privateArchive,
  synthetic = false,
  localSeriesAvailable = false,
}: {
  history: PublicHistory;
  onGoToMap?: () => void;
  replay: React.ReactNode;
  privateArchive?: React.ReactNode;
  synthetic?: boolean;
  localSeriesAvailable?: boolean;
}) {
  const { events, stations } = history;
  const [search, setSearch] = useState("");
  const [year, setYear] = useState("");
  const [station, setStation] = useState("");
  const [classification, setClassification] = useState("");
  const [quality, setQuality] = useState("");
  const [explore, setExplore] = useState<{ id: string; revision: number }>();
  const [sort, setSort] = useState("newest_first");
  const [eventId, setEventId] = useState(history.defaults?.event ?? "");

  const detailHeadingRef = useRef<HTMLHeadingElement>(null);

  const summary = summarizePublicHistory(events);
  const years = [...new Set(events.map(({ start }) => start.slice(0, 4)))].sort(
    (a, b) => a.localeCompare(b),
  );
  const verifiedStations = stations.filter(({ id }) =>
    events.some((event) =>
      event.stations.some(
        ({ stationId, hasVerifiedMeasurement }) =>
          stationId === id && hasVerifiedMeasurement,
      ),
    ),
  );

  const filtered = events
    .filter(
      (event) =>
        matchesPublicEventSearch(event, search) &&
        (!year || event.start.slice(0, 4) === year) &&
        (!quality || event.stations.some((obs) =>
          obs.status === quality && (!station || (station === obs.stationId && obs.hasVerifiedMeasurement)))) &&
        (!station ||
          event.stations.some(
            ({ stationId, hasVerifiedMeasurement }) =>
              stationId === station && hasVerifiedMeasurement,
          )) &&
        (!classification || event.classification === classification),
    )
    .sort((a, b) =>
      sort === "oldest_first"
        ? a.start.localeCompare(b.start)
        : b.start.localeCompare(a.start),
    );

  const selected = filtered.find(({ id }) => id === eventId) ?? filtered[0];
  const classes = [
    ["documented_urban_flood", historyClassificationLabels.documented_urban_flood],
    ["elevated_hydrological_event", historyClassificationLabels.elevated_hydrological_event],
  ] as const;

  const hasActiveFilters = Boolean(
    search.trim() || year || station || quality || classification || sort !== "newest_first",
  );

  const activeFilterPills: string[] = [];
  if (search.trim()) activeFilterPills.push(`Busca: "${search.trim()}"`);
  if (year) activeFilterPills.push(`Ano: ${year}`);
  if (quality) activeFilterPills.push(historyStatusLabels[quality as keyof typeof historyStatusLabels]);
  if (station) {
    const stationName =
      stations.find(({ id }) => id === station)?.name ?? station;
    activeFilterPills.push(`Estação: ${stationName}`);
  }
  if (classification === "documented_urban_flood" || classification === "elevated_hydrological_event") {
    activeFilterPills.push(
      `Classificação: ${historyClassificationLabels[classification]}`,
    );
  }
  if (sort === "oldest_first") activeFilterPills.push("Ordem: Cronológica");

  function handleResetFilters() {
    setSearch("");
    setYear("");
    setStation("");
    setQuality("");
    setClassification("");
    setSort("newest_first");
    setEventId(history.defaults?.event ?? "");
  }

  function handleJumpToDetail() {
    const target = detailHeadingRef.current;
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    target.focus({ preventScroll: true });
  }

  function handleReturnToTimeline() {
    if (!selected) return;
    const cardButton = document.getElementById(`history-card-${selected.id}`);
    if (cardButton) {
      cardButton.scrollIntoView({ behavior: "smooth", block: "center" });
      cardButton.focus({ preventScroll: true });
    }
  }

  const stationsWithReference = stations.filter(({ reference }) => reference);

  return (
    <section
      className="content-page history-page"
      aria-labelledby="history-page-title"
    >
      <div className="content-container">
        <header className="page-header history-page-header">
          <div>
            <span className="history-eyebrow">
              {synthetic
                ? "Catálogo sintético de teste"
                : "Acervo documental auditado · Rio Pomba"}
            </span>
            <h2 id="history-page-title">
              Histórico hidrológico e acervo de enchentes
            </h2>
            <p>
              {synthetic
                ? "Eventos e estações fictícios para testar filtros, comparação documental e fichas de procedência."
                : "Eventos catalogados do Rio Pomba em Santo Antônio de Pádua (RJ), com classificação documental, referências públicas e ressalvas por estação."}
            </p>
          </div>
          {onGoToMap && (
            <button
              type="button"
              className="secondary-action-btn"
              onClick={onGoToMap}
            >
              Voltar ao mapa
            </button>
          )}
        </header>

        <section
          className="history-kpi-section"
          aria-label="Indicadores do catálogo histórico"
        >
          <div className="history-kpi-strip">
            <div className="history-kpi-card">
              <span>Eventos catalogados</span>
              <strong>{summary.totalEvents}</strong>
              <small>Total disponível neste recorte público</small>
            </div>
            <div className="history-kpi-card history-kpi-card--urban">
              <span>Inundações urbanas documentadas</span>
              <strong>{summary.urbanFloodCount}</strong>
              <small>Com evidência documental pública de inundação</small>
            </div>
            <div className="history-kpi-card history-kpi-card--hydro">
              <span>Eventos hidrológicos elevados</span>
              <strong>{summary.elevatedEventCount}</strong>
              <small>Elevações catalogadas sem confirmação urbana</small>
            </div>
            <div className="history-kpi-card">
              <span>Período documental</span>
              <strong>{summary.periodLabel}</strong>
              <small>Intervalo coberto pelos registros publicados</small>
            </div>
          </div>
          <p className="history-kpi-footnote">
            Estes números representam exclusivamente os eventos catalogados neste
            acervo, não a totalidade das enchentes ou elevações ocorridas no
            período.
          </p>
        </section>

        <p className="official-notice-banner" role="note">
          {synthetic
            ? "Demonstração com dados fictícios. Consulte os órgãos oficiais para alertas e orientações."
            : "As réguas RHN e INEA têm referências independentes. Consulte os órgãos oficiais para alertas e orientações."}
        </p>

        <section
          className="card history-filters-card"
          aria-label="Filtros e busca da linha do tempo histórica"
        >
          <div className="history-search-row">
            <label className="history-filter-field" htmlFor="history-filter-search">
              <span className="history-filter-label">
                Buscar por título, ano ou código
              </span>
              <input
                id="history-filter-search"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  synthetic
                    ? "Ex.: 2000, fevereiro, DEMO-1999..."
                    : "Ex.: 2023, janeiro, cheia urbana..."
                }
              />
            </label>
          </div>
          <div className="history-filters-grid" style={{gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,200px),1fr))"}}>
            <label className="history-filter-field" htmlFor="history-filter-year">
              <span className="history-filter-label">Filtrar por ano</span>
              <select
                id="history-filter-year"
                value={year}
                onChange={(e) => setYear(e.target.value)}
              >
                <option value="">Todos os anos</option>
                {years.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-station">
              <span className="history-filter-label">
                Estação com medição verificada
              </span>
              <select
                id="history-filter-station"
                value={station}
                onChange={(e) => setStation(e.target.value)}
              >
                <option value="">Todas as estações</option>
                {verifiedStations.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-class">
              <span className="history-filter-label">
                Classificação documental
              </span>
              <select
                id="history-filter-class"
                value={classification}
                onChange={(e) => setClassification(e.target.value)}
              >
                <option value="">Todos os registros</option>
                {classes.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-quality">
              <span className="history-filter-label">Qualidade por estação</span>
              <select id="history-filter-quality" value={quality} onChange={(e) => setQuality(e.target.value)}>
                <option value="">Todos os estados</option>
                {Object.entries(historyStatusLabels).map(([id, label]) => (
                  <option key={id} value={id}>{label}</option>
                ))}
              </select>
            </label>
            <label className="history-filter-field" htmlFor="history-filter-sort">
              <span className="history-filter-label">Ordenação temporal</span>
              <select
                id="history-filter-sort"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                <option value="newest_first">Mais recentes primeiro</option>
                <option value="oldest_first">Cronológica</option>
              </select>
            </label>
          </div>

          <div className="history-filters-status">
            <div className="history-filters-status-meta">
              <output aria-live="polite">
                Exibindo {filtered.length} de {events.length} eventos catalogados.
              </output>
              {activeFilterPills.length > 0 && (
                <ul
                  className="history-active-filters"
                  aria-label="Filtros ativos"
                >
                  {activeFilterPills.map((pill) => (
                    <li key={pill}>{pill}</li>
                  ))}
                </ul>
              )}
            </div>
            {hasActiveFilters && (
              <button
                type="button"
                className="location-inline-btn"
                onClick={handleResetFilters}
              >
                Limpar filtros
              </button>
            )}
          </div>
        </section>

        {selected ? (
          <>
            <div className="history-mobile-jump-bar" role="region" aria-label="Atalho para a ficha selecionada">
              <div className="history-mobile-jump-meta">
                <span>Evento selecionado</span>
                <p>{selected.title}</p>
              </div>
              <button
                type="button"
                className="secondary-action-btn history-mobile-jump-btn"
                onClick={handleJumpToDetail}
              >
                Ir para a ficha ↓
              </button>
            </div>

            <div className="history-master-detail">
              <div className="history-timeline-column">
                <ol
                  className="history-timeline-list"
                  aria-label="Linha do tempo de eventos catalogados"
                >
                  {filtered.map((event) => {
                    const isSelected = selected.id === event.id;
                    const isUrban =
                      event.classification === "documented_urban_flood";
                    return (
                      <li className="history-timeline-item" key={event.id}>
                        <button
                          id={`history-card-${event.id}`}
                          className={`history-event-card ${
                            isSelected ? "selected" : ""
                          } ${isUrban ? "is-urban-flood" : "is-hydro-pulse"}`}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setEventId(event.id)}
                        >
                          <span className="history-card-top">
                            <span
                              className={`history-class-badge ${
                                isUrban ? "urban-flood" : "hydro-pulse"
                              }`}
                            >
                              <span
                                className="history-class-glyph"
                                aria-hidden="true"
                              />
                              {historyClassificationLabels[event.classification]}
                            </span>
                            {isSelected && (
                              <span className="history-selected-tag">
                                Selecionado
                              </span>
                            )}
                          </span>
                          <strong className="history-card-title">
                            {event.title}
                          </strong>
                          <span
                            className="history-card-dates"
                            title={`${event.start} a ${event.end}`}
                          >
                            {formatCivilDateRangePtBr(event.start, event.end)} ·{" "}
                            {event.id}
                          </span>
                          <span className="history-card-footer">
                            <span>
                              {event.stations.length}{" "}
                              {event.stations.length === 1
                                ? "estação relacionada"
                                : "estações relacionadas"}
                            </span>
                            <span className="history-card-cta">
                              {isSelected ? "Ficha aberta" : "Ver ficha →"}
                            </span>
                          </span>
                        </button>
                        {isSelected && (
                          <div className="history-card-mobile-action">
                            <button
                              type="button"
                              className="secondary-action-btn history-card-mobile-open-btn"
                              onClick={handleJumpToDetail}
                            >
                              Abrir ficha selecionada ↓
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </div>
              <div
                id="history-event-detail"
                className="history-detail-column"
              >
                <EventDetailPanel
                  event={selected}
                  stations={stations}
                  localSeriesAvailable={localSeriesAvailable}
                  onExplore={synthetic ? undefined : () =>
                    setExplore((prev) => ({ id: selected.id, revision: (prev?.revision ?? 0) + 1 }))}
                  detailHeadingRef={detailHeadingRef}
                  onReturnToTimeline={handleReturnToTimeline}
                />
              </div>
            </div>
          </>
        ) : (
          <div className="card history-empty-state" role="status">
            <p>Nenhum evento encontrado para os filtros selecionados.</p>
            <p className="history-empty-hint">
              Ajuste o termo de busca ou remova filtros para voltar a visualizar
              os {events.length} eventos catalogados.
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                className="secondary-action-btn"
                onClick={handleResetFilters}
              >
                Limpar filtros
              </button>
            )}
          </div>
        )}

        {!synthetic && events.length > 0 && (
          <HistoricalSeriesPanel history={history} explore={explore} localAvailable={localSeriesAvailable} />
        )}
        <EventComparisonPanel {...history} />

        <section
          className="history-lab-section"
          aria-labelledby="history-lab-heading"
        >
          <div className="history-lab-header">
            <div>
              <span className="history-lab-badge">
                Demonstração sintética · separada dos eventos reais
              </span>
              <h3 id="history-lab-heading">
                Replay de série sintética (validação de interface)
              </h3>
              <p>
                Área isolada para testar o visualizador de hidrograma com dados
                fictícios. Não representa nem substitui séries reais dos eventos
                acima.
              </p>
            </div>
          </div>
          {replay}
        </section>

        {privateArchive}

        {stationsWithReference.length > 0 && (
          <article className="card history-stations-audit-card">
            <h3>Referências institucionais das estações</h3>
            <p className="history-section-caption">
              Links públicos oficiais para consulta direta às páginas e
              relatórios das estações relacionadas ao acervo.
            </p>
            <ul className="history-stations-ref-grid">
              {stationsWithReference.map(({ id, name, gauge, reference }) => (
                <li key={id} className="history-station-ref-item">
                  <strong>{name}</strong>
                  <span className="history-station-ref-gauge">{gauge}</span>
                  {reference && (
                    <a
                      className="source-link"
                      href={reference.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {reference.label} ↗
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </article>
        )}
      </div>
    </section>
  );
}
