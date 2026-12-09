import type {
  HistoryStationStatus,
  PublicHistory,
  PublicHistoryEvent,
  PublicReference,
} from "./publicHistory.ts";

type StationEntry =
  | string
  | readonly [stationId: string, status: HistoryStationStatus, hasVerifiedMeasurement: boolean];

const REFERENCES = {
  "PROV-SGB-MANCHA-2024": {
    id: "PROV-SGB-MANCHA-2024",
    label: "SGB · relatório da mancha de Santo Antônio de Pádua",
    url: "https://rigeo.sgb.gov.br/bitstream/doc/25035/1/relatorio_sa_padua.pdf",
  },
  "PROV-SGB-SAH-2024": {
    id: "PROV-SGB-SAH-2024",
    label: "SGB · relatório anual SAH-Pomba 2024",
    url: "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf",
  },
  "PROV-SGB-SAH-2023": {
    id: "PROV-SGB-SAH-2023",
    label: "SGB · relatório anual SAH-Pomba 2023",
    url: "https://rigeo.sgb.gov.br/bitstream/doc/23915/1/relatorio_anual_sah_rio%20Pomba_2023.pdf",
  },
  "PROV-SGB-SAH-2022": {
    id: "PROV-SGB-SAH-2022",
    label: "SGB · relatório anual SAH-Pomba 2022",
    url: "https://rigeo.sgb.gov.br/bitstream/doc/22818/1/relatorio_anual_2022_sah_pomba.pdf",
  },
  "PROV-DECRETO-007-2020": {
    id: "PROV-DECRETO-007-2020",
    label: "Prefeitura · Decreto Municipal nº 007/2020, art. 1º, p. 1",
    url: "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2020/01-janeiro/decreto_no_007-20_.pdf",
  },
  "PROV-DECRETO-004-2022": {
    id: "PROV-DECRETO-004-2022",
    label: "Prefeitura · Decreto Municipal nº 004/2022",
    url: "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2022/01-janeiro/decreto_no_004-22.pdf",
  },
  "PROV-DECRETO-002-2023": {
    id: "PROV-DECRETO-002-2023",
    label: "Prefeitura · Decreto Municipal nº 002/2023",
    url: "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2023/decreto_no_002-23_-_institui_gabinete_de_crise_-_enchente.pdf",
  },
  "PROV-DECRETO-025-2026": {
    id: "PROV-DECRETO-025-2026",
    label: "Prefeitura · Decreto Municipal nº 025/2026",
    url: "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2026/03_marco/decreto_no_025-26_-__declara_situacao_de_emergencia_-_inundacao_180_dias.pdf.pdf",
  },
} as const satisfies Record<string, PublicReference>;

type ReferenceKey = keyof typeof REFERENCES;

const RHN_REVIEWED: readonly StationEntry[] = ["RHN-58790002", "RHN-58788600", "RHN-58770000"];
const ALL_REVIEWED: readonly StationEntry[] = [
  "RHN-58790002",
  "INEA-213042120",
  "RHN-58788600",
  "RHN-58770000",
];

function buildEvent(
  id: string,
  title: string,
  start: string,
  end: string,
  classification: PublicHistoryEvent["classification"],
  stations: readonly StationEntry[],
  referenceKeys: readonly ReferenceKey[],
  extra?: Pick<PublicHistoryEvent, "gapNote" | "documentaryStages">,
): PublicHistoryEvent {
  return {
    id,
    title,
    start,
    end,
    classification,
    stations: stations.map((entry) =>
      typeof entry === "string"
        ? { stationId: entry, status: "reviewed", hasVerifiedMeasurement: true }
        : { stationId: entry[0], status: entry[1], hasVerifiedMeasurement: entry[2] },
    ),
    references: referenceKeys.map((key) => ({ ...REFERENCES[key] })),
    ...(extra?.gapNote ? { gapNote: { ...extra.gapNote } } : {}),
    ...(extra?.documentaryStages
      ? { documentaryStages: extra.documentaryStages.map((stage) => ({ ...stage })) }
      : {}),
  };
}

// Precomputed public-only projection used by hosted builds so the private research catalog
// and analysis modules are never bundled into .next/server.
export const PUBLIC_HISTORY_SNAPSHOT: PublicHistory = {
  stations: [
    {
      id: "RHN-58790002",
      name: "Santo Antônio de Pádua II (SGB / ANA)",
      gauge: "Régua RHN 58790002 (cm)",
      reference: {
        id: "sgb-mancha",
        label: "SGB · referência da estação 58790002",
        url: "https://rigeo.sgb.gov.br/handle/doc/25035",
      },
    },
    {
      id: "INEA-213042120",
      name: "Santo Antônio de Pádua (INEA)",
      gauge: "Escala local INEA 213042120 (m)",
      reference: {
        id: "inea-padua",
        label: "INEA · estação Santo Antônio de Pádua",
        url: "https://alertadecheias.inea.rj.gov.br/alertadecheias/21304212020.html",
      },
    },
    {
      id: "RHN-58788600",
      name: "UHE Barra do Braúna Jusante",
      gauge: "Régua RHN 58788600 (cm)",
      reference: {
        id: "ana-hidroweb",
        label: "ANA · HidroWeb",
        url: "https://www.snirh.gov.br/hidroweb",
      },
    },
    {
      id: "RHN-58770000",
      name: "Cataguases (SGB / ANA)",
      gauge: "Régua RHN 58770000 (cm)",
      reference: {
        id: "sgb-sah",
        label: "SGB · relatório SAH-Pomba 2024",
        url: "https://rigeo.sgb.gov.br/handle/doc/24903",
      },
    },
    {
      id: "INEA-58789000",
      name: "Ponte Paraoquena (INEA)",
      gauge: "Escala local INEA / ANA 58789000 (m)",
      reference: {
        id: "inea-alerta",
        label: "INEA · Alerta de Cheias",
        url: "https://alertadecheias.inea.rj.gov.br/",
      },
    },
  ],
  defaults: {
    event: "HIST-2026-02-25",
    comparison: ["HIST-2022-01-08", "HIST-2026-02-25"],
  },
  events: [
    buildEvent(
      "HIST-2012-01-04",
      "Cheia de janeiro de 2012",
      "2012-01-02",
      "2012-01-06",
      "documented_urban_flood",
      [["RHN-58790002", "documentary", true], "INEA-213042120", ["RHN-58770000", "documentary", true]],
      ["PROV-SGB-MANCHA-2024", "PROV-SGB-SAH-2024"],
    ),
    buildEvent(
      "HIST-2020-01-25",
      "Cheia urbana de fim de janeiro de 2020",
      "2020-01-25",
      "2020-02-08",
      "documented_urban_flood",
      ["RHN-58790002", ["INEA-213042120", "unavailable", false], "RHN-58788600", "RHN-58770000"],
      ["PROV-SGB-SAH-2024", "PROV-DECRETO-007-2020"],
    ),
    buildEvent(
      "HIST-2020-02-13",
      "Evento hidrológico elevado de fevereiro de 2020",
      "2020-02-13",
      "2020-02-19",
      "elevated_hydrological_event",
      ["RHN-58790002", ["RHN-58788600", "partial", false], "RHN-58770000"],
      ["PROV-SGB-SAH-2024"],
    ),
    buildEvent(
      "HIST-2020-02-28",
      "Pulso hidrológico de fim de fevereiro e março de 2020",
      "2020-02-28",
      "2020-03-08",
      "elevated_hydrological_event",
      RHN_REVIEWED,
      ["PROV-SGB-SAH-2024"],
    ),
    buildEvent(
      "HIST-2022-01-08",
      "Enchente urbana de janeiro de 2022",
      "2022-01-08",
      "2022-01-14",
      "documented_urban_flood",
      ALL_REVIEWED,
      ["PROV-SGB-SAH-2024", "PROV-SGB-SAH-2022", "PROV-DECRETO-004-2022"],
    ),
    buildEvent(
      "HIST-2022-02-04",
      "Cheia de fevereiro de 2022",
      "2022-02-04",
      "2022-02-27",
      "documented_urban_flood",
      ALL_REVIEWED,
      ["PROV-SGB-SAH-2022"],
    ),
    buildEvent(
      "HIST-2023-01-08",
      "Enchente urbana de 8 de janeiro de 2023",
      "2022-12-31",
      "2023-01-16",
      "documented_urban_flood",
      ["RHN-58790002", ["INEA-213042120", "gap", false], ["RHN-58788600", "flatline", false], "RHN-58770000"],
      ["PROV-SGB-MANCHA-2024", "PROV-SGB-SAH-2024", "PROV-SGB-SAH-2023", "PROV-DECRETO-002-2023"],
      {
        gapNote: {
          stationId: "INEA-213042120",
          text: "A fonte INEA tem uma lacuna na cheia de 08/01/2023. O pulso posterior é um evento distinto.",
        },
        documentaryStages: [
          {
            label: "Tabela 5 do SAH-Pomba 2024 (SGB)",
            url: "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf#page=17",
            stageCm: 428,
          },
          {
            label: "Relatório da Mancha (SGB)",
            url: "https://rigeo.sgb.gov.br/bitstream/doc/25035/1/relatorio_sa_padua.pdf#page=12",
            stageCm: 431,
          },
        ],
      },
    ),
    buildEvent(
      "HIST-2023-01-21",
      "Pulso hidrológico de fim de janeiro de 2023",
      "2023-01-21",
      "2023-01-27",
      "elevated_hydrological_event",
      ["RHN-58790002", "INEA-213042120", ["RHN-58788600", "flatline", false], "RHN-58770000"],
      [],
    ),
    buildEvent(
      "HIST-2025-12-17",
      "Pulso hidrológico de dezembro de 2025",
      "2025-12-17",
      "2025-12-19",
      "elevated_hydrological_event",
      RHN_REVIEWED,
      [],
    ),
    buildEvent(
      "HIST-2026-02-05",
      "Pulso hidrológico do início de fevereiro de 2026",
      "2026-02-05",
      "2026-02-11",
      "elevated_hydrological_event",
      RHN_REVIEWED,
      [],
    ),
    buildEvent(
      "HIST-2026-02-25",
      "Enchente urbana de fevereiro–março de 2026",
      "2026-02-25",
      "2026-03-02",
      "documented_urban_flood",
      ALL_REVIEWED,
      ["PROV-DECRETO-025-2026"],
    ),
    buildEvent(
      "HIST-2026-03-14",
      "Pulso hidrológico de meados de março de 2026",
      "2026-03-14",
      "2026-03-15",
      "elevated_hydrological_event",
      RHN_REVIEWED,
      [],
    ),
    buildEvent(
      "HIST-2026-03-21",
      "Pulso hidrológico do fim de março de 2026",
      "2026-03-21",
      "2026-03-23",
      "elevated_hydrological_event",
      RHN_REVIEWED,
      [],
    ),
  ],
};
