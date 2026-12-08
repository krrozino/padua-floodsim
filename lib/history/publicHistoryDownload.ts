import {
  DEFAULT_SCIENTIFIC_LIMITATIONS,
} from "./exportFormats.ts";
import {
  gaugeCaveat,
  historyStatusLabels,
  type PublicHistoryEvent,
  type PublicStation,
} from "./publicHistory.ts";

type DownloadStation = Pick<PublicStation, "id" | "gauge" | "reference">;

function documentLines(event: PublicHistoryEvent, stations: readonly DownloadStation[]): string[] {
  const references = new Map(
    [...stations.flatMap(({ reference }) => reference ? [reference] : []), ...event.references]
      .map(({ id, label, url }) => [url, { id, label, url }]),
  );
  const gapNote = event.gapNote;
  return [
    `## ${event.id} · ${event.title}`,
    `- Período: ${event.start} a ${event.end}`,
    ...stations.map(({ id, gauge }) => `- Estação ${id} · ${gauge}`),
    `- ${gaugeCaveat}`,
    `- crosswalkValidated: false`,
    ...(gapNote && stations.some(({ id }) => id === gapNote.stationId)
      ? [`- ${gapNote.text}`]
      : []),
    "",
    ...(references.size ? [
      "Referências institucionais verificadas",
      ...Array.from(references.values(), ({ label, url }) => `- ${label} · <${url}>`),
    ] : []),
    "",
  ];
}

export function formatPublicEventSheet(event: PublicHistoryEvent, stations: readonly PublicStation[]): string {
  const selected = stations.filter(({ id }) => event.stations.some(({ stationId }) => stationId === id));
  return ["# Ficha de procedência", "", ...documentLines(event, selected)].join("\n");
}

export function formatPublicComparison(
  eventA: PublicHistoryEvent,
  eventB: PublicHistoryEvent,
  station: PublicStation,
): string {
  const events = [eventA, eventB].sort((a, b) => a.id.localeCompare(b.id));
  return [
    "# Comparação documental histórica",
    "",
    ...events.flatMap((event) => documentLines(event, [station])),
  ].join("\n");
}

export function formatPublicEventMetadataJson(
  event: PublicHistoryEvent,
  stations: readonly PublicStation[],
): string {
  const selectedStations = stations
    .filter(({ id }) => event.stations.some(({ stationId }) => stationId === id))
    .map((station) => {
      const obs = event.stations.find(({ stationId }) => stationId === station.id);
      return {
        stationId: station.id,
        name: station.name,
        gauge: station.gauge,
        status: obs?.status ?? "unavailable",
        statusLabel: historyStatusLabels[obs?.status ?? "unavailable"],
        hasVerifiedMeasurement: obs?.hasVerifiedMeasurement ?? false,
        crosswalkValidated: false as const,
        ...(station.reference ? { reference: station.reference } : {}),
      };
    })
    .sort((a, b) => a.stationId.localeCompare(b.stationId));

  const payload = {
    schemaVersion: 1,
    provenance: {
      datasetId: event.id,
      title: event.title,
      classification: event.classification,
      start: event.start,
      end: event.end,
      crosswalkValidated: false as const,
      gaugeCaveat,
    },
    conflicts: event.documentaryStages?.length ? 1 : 0,
    stations: selectedStations,
    references: [...event.references].sort((a, b) => a.id.localeCompare(b.id)),
    limitations: [
      gaugeCaveat,
      ...DEFAULT_SCIENTIFIC_LIMITATIONS,
    ],
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function downloadExportFile(
  filename: string,
  content: string,
  mimeType: string,
): void {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function downloadHistoryMarkdown(filename: string, content: string): void {
  downloadExportFile(filename, content, "text/markdown;charset=utf-8");
}
