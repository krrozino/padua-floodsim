"use client";

import { useHydroMonitoring } from "@/lib/hydro/useHydroMonitoring";
import { FloodHistorySection } from "@/components/history/FloodHistorySection";
import { HistoricalHydrographViewer } from "@/components/history/HistoricalHydrographViewer";
import { AnaRiverCard } from "@/components/monitoring/AnaRiverCard";
import { prepareSyntheticAnaHydrograph } from "@/lib/history/hydrographCore";
import type { PublicHistory } from "@/lib/history/publicHistory";
import { createAnaSyntheticSnapshot } from "@/lib/hydro/anaSynthetic";

const fictitiousHistory: PublicHistory = {
  stations: [
    { id: "DEMO-A", name: "Estação fictícia A", gauge: "Régua de teste A (cm)" },
    { id: "DEMO-B", name: "Estação fictícia B", gauge: "Régua de teste B (cm)" },
  ],
  events: [
    {
      id: "DEMO-2000-02", title: "Evento fictício · cheia de fevereiro",
      start: "2000-02-03", end: "2000-02-04", classification: "documented_urban_flood",
      stations: [
        { stationId: "DEMO-A", status: "reviewed", hasVerifiedMeasurement: true },
        { stationId: "DEMO-B", status: "gap", hasVerifiedMeasurement: false },
      ],
      references: [],
    },
    {
      id: "DEMO-1999-12", title: "Evento fictício · pulso de dezembro",
      start: "1999-12-08", end: "1999-12-08", classification: "elevated_hydrological_event",
      stations: [
        { stationId: "DEMO-A", status: "reviewed", hasVerifiedMeasurement: true },
        { stationId: "DEMO-B", status: "reviewed", hasVerifiedMeasurement: true },
      ],
      references: [],
    },
  ],
};

export default function AcademicTest() {
  const monitoring = useHydroMonitoring(true);
  const snapshot = createAnaSyntheticSnapshot(new Date("2000-02-04T03:00:00Z"));
  const hydrograph = prepareSyntheticAnaHydrograph(snapshot.rows.map(({ measuredAt, stageM }) => ({
    timestampUtc: measuredAt,
    stageCm: stageM === null ? null : stageM * 100,
    qualityFlag: stageM === null ? "missing" : "valid",
  })));

  return (
    <main>
      <header className="content-container">
        <h1>Pádua FloodSim · TEST acadêmico</h1>
        <p>Eventos fictícios e cotas sintéticas. INEA desligado.</p>
        <nav aria-label="Demonstrações">
          <a className="source-link" href="#historico">Histórico</a>{" · "}
          <a className="source-link" href="#rio-agora">Rio Agora</a>
        </nav>
      </header>
      <div id="historico">
        <FloodHistorySection history={fictitiousHistory} synthetic replay={
          <details className="card history-stations-audit-card">
            <summary>Reproduzir série sintética no Histórico</summary>
            <p>Série fictícia fixa em intervalos de 15 minutos, com zero válido e uma lacuna.</p>
            {hydrograph.status === "ready"
              ? <HistoricalHydrographViewer hydrograph={hydrograph} />
              : <p role="status">{hydrograph.message}</p>}
          </details>
        } />
      </div>
      <section id="rio-agora" className="content-container" aria-label="Rio Agora sintético">
        <AnaRiverCard monitoring={monitoring} showMapContext={false} />
      </section>
    </main>
  );
}
