import {
  gaugeCaveat,
  type PublicHistoryEvent, type PublicStation,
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

export function downloadHistoryMarkdown(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
