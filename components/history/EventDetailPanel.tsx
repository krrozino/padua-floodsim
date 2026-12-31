"use client";

import type { RefObject } from "react";
import {
  formatCivilDateRangePtBr,
  gaugeCaveat,
  historyClassificationDescriptions,
  historyClassificationLabels,
  historyStatusLabels,
  type HistoryStationStatus,
  type PublicHistoryEvent,
  type PublicStation,
} from "@/lib/history/publicHistory";
import {
  downloadExportFile,
  downloadHistoryMarkdown,
  formatPublicEventMetadataJson,
  formatPublicEventSheet,
} from "@/lib/history/publicHistoryDownload";

function getStatusTone(status: HistoryStationStatus): "ok" | "warn" | "muted" {
  if (status === "reviewed" || status === "documentary") return "ok";
  if (status === "gap" || status === "flatline" || status === "partial") {
    return "warn";
  }
  return "muted";
}

export function EventDetailPanel({
  event,
  stations,
  localSeriesAvailable = false,
  onExplore,
  detailHeadingRef,
  onReturnToTimeline,
}: {
  event: PublicHistoryEvent;
  stations: readonly PublicStation[];
  localSeriesAvailable?: boolean;
  onExplore?: () => void;
  detailHeadingRef?: RefObject<HTMLHeadingElement | null>;
  onReturnToTimeline?: () => void;
}) {
  const isUrban = event.classification === "documented_urban_flood";
  const stationsWithIssues = event.stations.filter(
    ({ status }) =>
      status === "gap" || status === "flatline" || status === "partial",
  );
  const stationsVerified = event.stations.filter(
    ({ hasVerifiedMeasurement }) => hasVerifiedMeasurement,
  );

  return (
    <article
      className="card history-detail-panel"
      aria-labelledby="history-detail-event-title"
    >
      {/* 1. Identificação e período */}
      <header className="history-detail-header">
        <div className="history-detail-header-bar">
          <div className="history-detail-badges">
            <code className="history-id-pill">{event.id}</code>
            <span
              className={`history-class-badge ${
                isUrban ? "urban-flood" : "hydro-pulse"
              }`}
            >
              <span className="history-class-glyph" aria-hidden="true" />
              {historyClassificationLabels[event.classification]}
            </span>
          </div>
          {onReturnToTimeline && (
            <button
              type="button"
              className="location-inline-btn history-return-list-btn"
              onClick={onReturnToTimeline}
            >
              Voltar à lista ↑
            </button>
          )}
        </div>

        <h3
          id="history-detail-event-title"
          ref={detailHeadingRef}
          tabIndex={-1}
        >
          {event.title}
        </h3>

        <p className="history-detail-dates">
          <strong>Período documental:</strong>{" "}
          {formatCivilDateRangePtBr(event.start, event.end, "long")}
        </p>
        <p className="history-detail-window-note">
          Datas civis originais preservadas:{" "}
          <time dateTime={event.start}>{event.start}</time> a{" "}
          <time dateTime={event.end}>{event.end}</time>.
        </p>
      </header>

      {/* 2. Classificação documental */}
      <section className="history-detail-section">
        <h4>Classificação documental</h4>
        <div className="history-detail-summary-box">
          <p>
            <strong>{historyClassificationLabels[event.classification]}:</strong>{" "}
            {historyClassificationDescriptions[event.classification]}
          </p>
        </div>
      </section>

      {/* 3. Referências e evidências */}
      <section className="history-detail-section">
        <h4>Referências e evidências públicas</h4>
        {event.documentaryStages && event.documentaryStages.length > 0 && (
          <div className="history-divergence-callout" role="note">
            <strong>Divergência documental comprovada entre referências</strong>
            <p>
              Divergência documental na régua RHN 58790002.
              {event.documentaryStages.map(({ label, url, stageCm }) => (
                <span key={url}>
                  {" "}
                  <a
                    className="source-link"
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {label}
                  </a>{" "}
                  registra {stageCm} cm.
                </span>
              ))}
            </p>
          </div>
        )}
        {event.references.length > 0 ? (
          <ul className="history-references-list">
            {event.references.map(({ id, label, url }) => (
              <li key={id}>
                <a
                  className="source-link"
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {label} ↗
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="history-section-caption">
            Nenhuma referência institucional pública vinculada a este registro.
          </p>
        )}
      </section>

      {/* 4. Estações hidrológicas relacionadas */}
      <section className="history-detail-section">
        <h4>Estações hidrológicas relacionadas</h4>
        <p className="history-section-caption">
          Cada estação preserva sua própria régua e avaliação de qualidade.
          Percentuais privados de cobertura não são publicados nesta superfície.
        </p>
        <div className="table-scroll">
          <table
            className="stages-table"
            aria-label="Cobertura e qualidade por estação"
          >
            <thead>
              <tr>
                <th>Estação e régua</th>
                <th>Cobertura</th>
                <th>Qualidade e lacunas</th>
              </tr>
            </thead>
            <tbody>
              {event.stations.map(({ stationId, status }) => {
                const station = stations.find(({ id }) => id === stationId);
                if (!station) return null;
                const tone = getStatusTone(status);
                return (
                  <tr key={stationId}>
                    <th scope="row">
                      {station.name} · {station.gauge}
                    </th>
                    <td>Cobertura do evento não publicada</td>
                    <td>
                      <span className={`history-avail-pill ${tone}`}>
                        {historyStatusLabels[status]}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* 5. Qualidade e lacunas */}
      <section className="history-detail-section">
        <h4>Qualidade e lacunas</h4>
        {event.gapNote && (
          <div className="history-gap-callout" role="note">
            <strong>Ressalva de lacuna documental</strong>
            <p>{event.gapNote.text}</p>
          </div>
        )}
        <ul className="history-quality-notes">
          <li>{gaugeCaveat}</li>
          {stationsVerified.length > 0 ? (
            <li>
              Há registro de medição verificada no catálogo público para{" "}
              {stationsVerified.length}{" "}
              {stationsVerified.length === 1 ? "estação" : "estações"} deste
              evento, sem publicação de séries brutas ou picos restritos.
            </li>
          ) : (
            <li>
              Nenhuma estação deste evento possui medição verificada sinalizada
              neste recorte público.
            </li>
          )}
          {stationsWithIssues.length > 0 && (
            <li>
              Constam alertas de qualidade ou lacunas em{" "}
              {stationsWithIssues.length}{" "}
              {stationsWithIssues.length === 1 ? "estação" : "estações"} (veja a
              tabela acima).
            </li>
          )}
        </ul>
      </section>

      {/* 6. Compatibilidade com o mapa */}
      <section className="history-detail-section">
        <h4>Compatibilidade com o mapa</h4>
        <div className="history-blocked-notice" role="note">
          <p>
            <strong>Associação histórica ao mapa bloqueada:</strong>{" "}
            {gaugeCaveat}
          </p>
          <p>
            Evidências documentais de inundação urbana não validam manchas
            estáticas de inundação. Os 11 cenários oficiais do SGB no mapa
            permanecem independentes e não são acionados a partir desta ficha.
          </p>
        </div>
      </section>

      {/* 7. Disponibilidade de séries */}
      <section className="history-detail-section">
        <h4>Disponibilidade de séries e replay</h4>
        {!localSeriesAvailable ? (
          <div className="history-series-status-card" role="note">
            <strong>Consulta ao acervo local indisponível aqui</strong>
            <p>
              Séries contínuas e replay interativo indisponíveis para eventos reais neste ambiente.
              Resumos históricos têm disponibilidade e direitos próprios.
            </p>
          </div>
        ) : (
          <p className="history-series-lead">
            As séries de pesquisa dependem da estação e da verificação do arquivo local.
          </p>
        )}
        {onExplore && (
          <>
            <p className="history-section-caption">
              Use as datas documentais para procurar registros. A janela de consulta
              não define o início ou o fim da inundação.
            </p>
            <button type="button" className="secondary-action-btn" onClick={onExplore}>
              Explorar séries deste período ↓
            </button>
          </>
        )}
      </section>

      {/* 8. Exportações autorizadas */}
      <section className="history-detail-section">
        <h4>Exportações documentais autorizadas</h4>
        <p className="history-section-caption">
          Os arquivos abaixo contêm somente metadados públicos, ressalvas
          científicas e links institucionais verificados — nunca séries brutas
          ou campos restritos de acervo.
        </p>
        <div className="history-exports-grid">
          <div className="history-export-item">
            <div>
              <strong>Ficha de procedência (Markdown)</strong>
              <p>
                Resumo legível com identificação do evento, período, estações,
                ressalva de zero da régua (<code>crosswalkValidated: false</code>)
                e links verificados.
              </p>
            </div>
            <button
              type="button"
              className="secondary-action-btn"
              onClick={() =>
                downloadHistoryMarkdown(
                  `procedencia-${event.id}.md`,
                  formatPublicEventSheet(event, stations),
                )
              }
            >
              Baixar ficha de procedência (Markdown)
            </button>
          </div>
          <div className="history-export-item">
            <div>
              <strong>Metadados de procedência (JSON)</strong>
              <p>
                Pacote estruturado (<code>schemaVersion: 1</code>) com status
                por estação, contagem de conflitos documentais, referências e
                limitações científicas.
              </p>
            </div>
            <button
              type="button"
              className="stage-chip"
              onClick={() =>
                downloadExportFile(
                  `procedencia-${event.id}.metadata.json`,
                  formatPublicEventMetadataJson(event, stations),
                  "application/json;charset=utf-8",
                )
              }
            >
              Baixar metadados de procedência (JSON)
            </button>
          </div>
        </div>
      </section>
    </article>
  );
}
