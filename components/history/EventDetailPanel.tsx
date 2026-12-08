"use client";

import { useEffect, useState } from "react";
import { HistoricalHydrographViewer } from "@/components/history/HistoricalHydrographViewer";
import type { PreparedHydrographResult } from "@/lib/history/hydrographCore";
import {
  gaugeCaveat,
  historyStatusLabels,
  type PublicHistoryEvent,
  type PublicStation,
} from "@/lib/history/publicHistory";
import {
  downloadExportFile,
  downloadHistoryMarkdown,
  formatPublicEventMetadataJson,
  formatPublicEventSheet,
} from "@/lib/history/publicHistoryDownload";

type ReadyHydrograph = Extract<PreparedHydrographResult, { status: "ready" }>;

type LocalSeriesState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly stationId: string;
      readonly sourceFile: string;
      readonly sourceSha256: string;
      readonly hydrograph: ReadyHydrograph;
    }
  | { readonly status: "blocked"; readonly message: string };

export function EventDetailPanel({
  event,
  stations,
}: {
  event: PublicHistoryEvent;
  stations: readonly PublicStation[];
}) {
  const defaultStationId =
    event.stations.find((s) => s.hasVerifiedMeasurement)?.stationId ??
    event.stations[0]?.stationId ??
    "";
  const [selectedStationId, setSelectedStationId] = useState(defaultStationId);
  const [localSeries, setLocalSeries] = useState<LocalSeriesState>({
    status: "idle",
  });

  useEffect(() => {
    setSelectedStationId(defaultStationId);
    setLocalSeries({ status: "idle" });
  }, [event.id, defaultStationId]);

  async function handleLoadLocalSeries() {
    if (!selectedStationId) return;
    setLocalSeries({ status: "loading" });
    try {
      const params = new URLSearchParams({
        eventId: event.id,
        stationId: selectedStationId,
      });
      const response = await fetch(
        `/api/history/local-series?${params.toString()}`,
        { cache: "no-store" },
      );
      const data = (await response.json()) as {
        status?: string;
        message?: string;
        crosswalkValidated?: boolean;
        sourceFile?: string;
        sourceSha256?: string;
        hydrograph?: PreparedHydrographResult;
      };
      if (
        response.ok &&
        data.status === "ready" &&
        data.crosswalkValidated === false &&
        data.hydrograph?.status === "ready"
      ) {
        setLocalSeries({
          status: "ready",
          stationId: selectedStationId,
          sourceFile: data.sourceFile ?? "",
          sourceSha256: data.sourceSha256 ?? "",
          hydrograph: data.hydrograph,
        });
      } else {
        setLocalSeries({
          status: "blocked",
          message:
            data.message ??
            "Série contínua local indisponível ou bloqueada neste ambiente.",
        });
      }
    } catch {
      setLocalSeries({
        status: "blocked",
        message: "Não foi possível consultar a série local autorizada.",
      });
    }
  }

  const activeStation = stations.find(({ id }) => id === selectedStationId);

  return (
    <article className="card history-detail-panel">
      <h3>{event.title}</h3>
      <p>
        <code>{event.id}</code> · {event.start} a {event.end}
      </p>
      {event.documentaryStages && (
        <p>
          Divergência documental na régua RHN 58790002.
          {event.documentaryStages.map(({ label, url, stageCm }) => (
            <span key={url}>
              {" "}
              <a className="source-link" href={url}>
                {label}
              </a>{" "}
              registra {stageCm} cm.
            </span>
          ))}
        </p>
      )}
      {event.gapNote && <p>{event.gapNote.text}</p>}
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
              return (
                <tr key={stationId}>
                  <th scope="row">
                    {station.name} · {station.gauge}
                  </th>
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

      {localSeries.status !== "ready" && (
        <p>Séries contínuas e replay interativo indisponíveis para eventos reais.</p>
      )}

      {event.stations.length > 0 && (
        <div className="history-detail-section">
          <div className="hydrograph-interval-controls">
            <label htmlFor={`local-series-station-${event.id}`}>
              Estação para consulta local autorizada:
            </label>
            <select
              id={`local-series-station-${event.id}`}
              value={selectedStationId}
              onChange={(e) => {
                setSelectedStationId(e.target.value);
                setLocalSeries({ status: "idle" });
              }}
            >
              {event.stations.map(({ stationId }) => {
                const st = stations.find(({ id }) => id === stationId);
                return (
                  <option key={stationId} value={stationId}>
                    {st ? `${st.name} (${stationId})` : stationId}
                  </option>
                );
              })}
            </select>
            <button
              type="button"
              className="secondary-action-btn"
              onClick={handleLoadLocalSeries}
              disabled={localSeries.status === "loading"}
            >
              {localSeries.status === "loading"
                ? "Consultando acervo local…"
                : "Carregar série local autorizada"}
            </button>
          </div>
          {localSeries.status === "blocked" && (
            <p role="status">{localSeries.message}</p>
          )}
          {localSeries.status === "ready" && (
            <div className="history-obs-note">
              <p>
                <strong>Série local autorizada carregada</strong> ·{" "}
                <code>crosswalkValidated: false</code> · os 11 cenários oficiais
                do SGB (300–550 cm, zero 79,709 m, <code>hgeoHNOR_IMBITUBA</code>)
                permanecem independentes e não são acionados automaticamente.
              </p>
              <HistoricalHydrographViewer
                hydrograph={localSeries.hydrograph}
                exportProvenance={{
                  datasetId: event.id,
                  title: event.title,
                  stationId: localSeries.stationId,
                  stationName:
                    activeStation?.name ?? localSeries.hydrograph.stationName,
                  source: localSeries.sourceFile,
                  classification: "processed",
                  authorizationStatus: "authorized",
                  unit: localSeries.hydrograph.nativeStageUnit,
                  timezone: "UTC",
                  sourceOffset: "UTC",
                  crosswalkValidated: false,
                  datumContinuityVerified: false,
                  sourceSha256: localSeries.sourceSha256,
                  referenceUrls: event.references.map((r) => r.url),
                  limitations: [gaugeCaveat],
                }}
              />
            </div>
          )}
        </div>
      )}

      {event.references.length > 0 && (
        <ul>
          {event.references.map(({ id, label, url }) => (
            <li key={id}>
              <a className="source-link" href={url}>
                {label}
              </a>
            </li>
          ))}
        </ul>
      )}
      <div className="hydrograph-replay-buttons">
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
    </article>
  );
}
