// This projection runs in the server page. Client components import only the public contract.
import { HISTORICAL_FLOOD_EVENTS, PROVENANCE_ARTIFACTS } from "./catalog.ts";
import { hasVerifiedStationMeasurement } from "./analysis.ts";
import type { HistoricalFloodEvent, ProvenanceArtifact, StationEventObservation } from "./contract.ts";
import type { HistoryStationStatus, PublicHistory, PublicReference, PublicStation } from "./publicHistory.ts";

const stations: PublicStation[] = [
  { id: "RHN-58790002", name: "Santo Antônio de Pádua II (SGB / ANA)", gauge: "Régua RHN 58790002 (cm)", reference: { id: "sgb-mancha", label: "SGB · referência da estação 58790002", url: "https://rigeo.sgb.gov.br/handle/doc/25035" } },
  { id: "INEA-213042120", name: "Santo Antônio de Pádua (INEA)", gauge: "Escala local INEA 213042120 (m)", reference: { id: "inea-padua", label: "INEA · estação Santo Antônio de Pádua", url: "https://alertadecheias.inea.rj.gov.br/alertadecheias/21304212020.html" } },
  { id: "RHN-58788600", name: "UHE Barra do Braúna Jusante", gauge: "Régua RHN 58788600 (cm)", reference: { id: "ana-hidroweb", label: "ANA · HidroWeb", url: "https://www.snirh.gov.br/hidroweb" } },
  { id: "RHN-58770000", name: "Cataguases (SGB / ANA)", gauge: "Régua RHN 58770000 (cm)", reference: { id: "sgb-sah", label: "SGB · relatório SAH-Pomba 2024", url: "https://rigeo.sgb.gov.br/handle/doc/24903" } },
  { id: "INEA-58789000", name: "Ponte Paraoquena (INEA)", gauge: "Escala local INEA / ANA 58789000 (m)", reference: { id: "inea-alerta", label: "INEA · Alerta de Cheias", url: "https://alertadecheias.inea.rj.gov.br/" } },
];

const eventTitles = new Map([
  ["HIST-2012-01-04", "Cheia de janeiro de 2012"],
  ["HIST-2020-01-25", "Cheia urbana de fim de janeiro de 2020"],
  ["HIST-2020-02-13", "Evento hidrológico elevado de fevereiro de 2020"],
  ["HIST-2020-02-28", "Pulso hidrológico de fim de fevereiro e março de 2020"],
  ["HIST-2022-01-08", "Enchente urbana de janeiro de 2022"],
  ["HIST-2022-02-04", "Cheia de fevereiro de 2022"],
  ["HIST-2023-01-08", "Enchente urbana de 8 de janeiro de 2023"],
  ["HIST-2023-01-21", "Pulso hidrológico de fim de janeiro de 2023"],
  ["HIST-2025-12-17", "Pulso hidrológico de dezembro de 2025"],
  ["HIST-2026-02-05", "Pulso hidrológico do início de fevereiro de 2026"],
  ["HIST-2026-02-25", "Enchente urbana de fevereiro–março de 2026"],
  ["HIST-2026-03-14", "Pulso hidrológico de meados de março de 2026"],
  ["HIST-2026-03-21", "Pulso hidrológico do fim de março de 2026"],
]);

const approvedReferences = new Map([
  ["PROV-SGB-MANCHA-2024",{"label":"SGB · relatório da mancha de Santo Antônio de Pádua","url":"https://rigeo.sgb.gov.br/bitstream/doc/25035/1/relatorio_sa_padua.pdf"}],
  ["PROV-SGB-SAH-2024",{"label":"SGB · relatório anual SAH-Pomba 2024","url":"https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"}],
  ["PROV-SGB-SAH-2023",{"label":"SGB · relatório anual SAH-Pomba 2023","url":"https://rigeo.sgb.gov.br/bitstream/doc/23915/1/relatorio_anual_sah_rio%20Pomba_2023.pdf"}],
  ["PROV-SGB-SAH-2022",{"label":"SGB · relatório anual SAH-Pomba 2022","url":"https://rigeo.sgb.gov.br/bitstream/doc/22818/1/relatorio_anual_2022_sah_pomba.pdf"}],
  ["PROV-DECRETO-007-2020",{"label":"Prefeitura · Decreto Municipal nº 007/2020, art. 1º, p. 1","url":"https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2020/01-janeiro/decreto_no_007-20_.pdf"}],
  ["PROV-DECRETO-004-2022",{"label":"Prefeitura · Decreto Municipal nº 004/2022","url":"https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2022/01-janeiro/decreto_no_004-22.pdf"}],
  ["PROV-DECRETO-002-2023",{"label":"Prefeitura · Decreto Municipal nº 002/2023","url":"https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2023/decreto_no_002-23_-_institui_gabinete_de_crise_-_enchente.pdf"}],
  ["PROV-DECRETO-025-2026",{"label":"Prefeitura · Decreto Municipal nº 025/2026","url":"https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2026/03_marco/decreto_no_025-26_-__declara_situacao_de_emergencia_-_inundacao_180_dias.pdf.pdf"}],
]);

const publicStatus: Record<StationEventObservation["availability"], HistoryStationStatus> = {
  verified_telemetry: "reviewed",
  verified_documentary_peak: "documentary",
  unavailable_critical_gap: "gap",
  suspect_flatline: "flatline",
  partial_coverage_unusable: "partial",
  not_audited_for_period: "unavailable",
};

const publicDate = /^\d{4}-\d{2}-\d{2}$/;

function publicReferences(event: HistoricalFloodEvent, artifacts: readonly ProvenanceArtifact[]): PublicReference[] {
  const ids = new Set(event.stationObservations.flatMap(record => record.provenanceIds));
  const documents = event.documentaryEvidence.filter(doc => doc.kind !== "external_photograph" && !doc.photoAttribution);
  return artifacts.flatMap(({ id, accessStatus, url }) => {
    const approved = approvedReferences.get(id);
    const linked = ids.has(id) || documents.some(doc => doc.url === approved?.url);
    return linked && accessStatus === "verified_public" && approved?.url === url
      ? [{ id, label: approved.label, url: approved.url }]
      : [];
  });
}

export function projectPublicHistory(
  events = HISTORICAL_FLOOD_EVENTS,
  artifacts = PROVENANCE_ARTIFACTS,
): PublicHistory {
  const stationIds = new Set(stations.map(({ id }) => id));
  return {
    stations,
    defaults: { event: "HIST-2026-02-25", comparison: ["HIST-2022-01-08", "HIST-2026-02-25"] },
    events: events.flatMap((event) => {
      const title = eventTitles.get(event.id);
      if (!title || !publicDate.test(event.startDateIso) || !publicDate.test(event.endDateIso)) return [];
      const classification = event.classification === "documented_urban_flood"
        ? "documented_urban_flood"
        : "elevated_hydrological_event";
      const references = publicReferences(event, artifacts);
      const sah = references.find(({ id }) => id === "PROV-SGB-SAH-2024");
      const inundation = references.find(({ id }) => id === "PROV-SGB-MANCHA-2024");
      return [{
        id: event.id,
        title,
        start: event.startDateIso,
        end: event.endDateIso,
        classification,
        stations: event.stationObservations
          .filter(({ stationId }) => stationIds.has(stationId))
          .map(({ stationId, availability }) => ({
            stationId,
            status: publicStatus[availability] ?? "unavailable",
            hasVerifiedMeasurement: hasVerifiedStationMeasurement(event, stationId),
          })),
        references,
        ...(event.id === "HIST-2023-01-08" ? {
          gapNote: { stationId: "INEA-213042120", text: "A fonte INEA tem uma lacuna na cheia de 08/01/2023. O pulso posterior é um evento distinto." },
        } : {}),
        ...(event.id === "HIST-2023-01-08" && sah && inundation ? {
          documentaryStages: [
            { label: "Tabela 5 do SAH-Pomba 2024 (SGB)", url: sah.url + "#page=17", stageCm: 428 },
            { label: "Relatório da Mancha (SGB)", url: inundation.url + "#page=12", stageCm: 431 },
          ],
        } : {}),
      }];
    }),
  };
}
