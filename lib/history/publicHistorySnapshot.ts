import type { PublicHistory } from "./publicHistory.ts";

// Precomputed public-only projection used by hosted builds so the private research catalog
// and analysis modules are never bundled into .next/server.
export const PUBLIC_HISTORY_SNAPSHOT: PublicHistory = {
  "stations": [
    {
      "id": "RHN-58790002",
      "name": "Santo Antônio de Pádua II (SGB / ANA)",
      "gauge": "Régua RHN 58790002 (cm)",
      "reference": {
        "id": "sgb-mancha",
        "label": "SGB · referência da estação 58790002",
        "url": "https://rigeo.sgb.gov.br/handle/doc/25035"
      }
    },
    {
      "id": "INEA-213042120",
      "name": "Santo Antônio de Pádua (INEA)",
      "gauge": "Escala local INEA 213042120 (m)",
      "reference": {
        "id": "inea-padua",
        "label": "INEA · estação Santo Antônio de Pádua",
        "url": "https://alertadecheias.inea.rj.gov.br/alertadecheias/21304212020.html"
      }
    },
    {
      "id": "RHN-58788600",
      "name": "UHE Barra do Braúna Jusante",
      "gauge": "Régua RHN 58788600 (cm)",
      "reference": {
        "id": "ana-hidroweb",
        "label": "ANA · HidroWeb",
        "url": "https://www.snirh.gov.br/hidroweb"
      }
    },
    {
      "id": "RHN-58770000",
      "name": "Cataguases (SGB / ANA)",
      "gauge": "Régua RHN 58770000 (cm)",
      "reference": {
        "id": "sgb-sah",
        "label": "SGB · relatório SAH-Pomba 2024",
        "url": "https://rigeo.sgb.gov.br/handle/doc/24903"
      }
    },
    {
      "id": "INEA-58789000",
      "name": "Ponte Paraoquena (INEA)",
      "gauge": "Escala local INEA / ANA 58789000 (m)",
      "reference": {
        "id": "inea-alerta",
        "label": "INEA · Alerta de Cheias",
        "url": "https://alertadecheias.inea.rj.gov.br/"
      }
    }
  ],
  "defaults": {
    "event": "HIST-2026-02-25",
    "comparison": [
      "HIST-2022-01-08",
      "HIST-2026-02-25"
    ]
  },
  "events": [
    {
      "id": "HIST-2012-01-04",
      "title": "Cheia de janeiro de 2012",
      "start": "2012-01-02",
      "end": "2012-01-06",
      "classification": "documented_urban_flood",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "documentary",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "documentary",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-MANCHA-2024",
          "label": "SGB · relatório da mancha de Santo Antônio de Pádua",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/25035/1/relatorio_sa_padua.pdf"
        },
        {
          "id": "PROV-SGB-SAH-2024",
          "label": "SGB · relatório anual SAH-Pomba 2024",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"
        }
      ]
    },
    {
      "id": "HIST-2020-01-25",
      "title": "Cheia urbana de fim de janeiro de 2020",
      "start": "2020-01-25",
      "end": "2020-02-08",
      "classification": "documented_urban_flood",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "unavailable",
          "hasVerifiedMeasurement": false
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-SAH-2024",
          "label": "SGB · relatório anual SAH-Pomba 2024",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"
        },
        {
          "id": "PROV-DECRETO-007-2020",
          "label": "Prefeitura · Decreto Municipal nº 007/2020, art. 1º, p. 1",
          "url": "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2020/01-janeiro/decreto_no_007-20_.pdf"
        }
      ]
    },
    {
      "id": "HIST-2020-02-13",
      "title": "Evento hidrológico elevado de fevereiro de 2020",
      "start": "2020-02-13",
      "end": "2020-02-19",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "partial",
          "hasVerifiedMeasurement": false
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-SAH-2024",
          "label": "SGB · relatório anual SAH-Pomba 2024",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"
        }
      ]
    },
    {
      "id": "HIST-2020-02-28",
      "title": "Pulso hidrológico de fim de fevereiro e março de 2020",
      "start": "2020-02-28",
      "end": "2020-03-08",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-SAH-2024",
          "label": "SGB · relatório anual SAH-Pomba 2024",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"
        }
      ]
    },
    {
      "id": "HIST-2022-01-08",
      "title": "Enchente urbana de janeiro de 2022",
      "start": "2022-01-08",
      "end": "2022-01-14",
      "classification": "documented_urban_flood",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-SAH-2024",
          "label": "SGB · relatório anual SAH-Pomba 2024",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"
        },
        {
          "id": "PROV-SGB-SAH-2022",
          "label": "SGB · relatório anual SAH-Pomba 2022",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/22818/1/relatorio_anual_2022_sah_pomba.pdf"
        },
        {
          "id": "PROV-DECRETO-004-2022",
          "label": "Prefeitura · Decreto Municipal nº 004/2022",
          "url": "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2022/01-janeiro/decreto_no_004-22.pdf"
        }
      ]
    },
    {
      "id": "HIST-2022-02-04",
      "title": "Cheia de fevereiro de 2022",
      "start": "2022-02-04",
      "end": "2022-02-27",
      "classification": "documented_urban_flood",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-SAH-2022",
          "label": "SGB · relatório anual SAH-Pomba 2022",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/22818/1/relatorio_anual_2022_sah_pomba.pdf"
        }
      ]
    },
    {
      "id": "HIST-2023-01-08",
      "title": "Enchente urbana de 8 de janeiro de 2023",
      "start": "2022-12-31",
      "end": "2023-01-16",
      "classification": "documented_urban_flood",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "gap",
          "hasVerifiedMeasurement": false
        },
        {
          "stationId": "RHN-58788600",
          "status": "flatline",
          "hasVerifiedMeasurement": false
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-SGB-MANCHA-2024",
          "label": "SGB · relatório da mancha de Santo Antônio de Pádua",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/25035/1/relatorio_sa_padua.pdf"
        },
        {
          "id": "PROV-SGB-SAH-2024",
          "label": "SGB · relatório anual SAH-Pomba 2024",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf"
        },
        {
          "id": "PROV-SGB-SAH-2023",
          "label": "SGB · relatório anual SAH-Pomba 2023",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/23915/1/relatorio_anual_sah_rio%20Pomba_2023.pdf"
        },
        {
          "id": "PROV-DECRETO-002-2023",
          "label": "Prefeitura · Decreto Municipal nº 002/2023",
          "url": "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2023/decreto_no_002-23_-_institui_gabinete_de_crise_-_enchente.pdf"
        }
      ],
      "gapNote": {
        "stationId": "INEA-213042120",
        "text": "A fonte INEA tem uma lacuna na cheia de 08/01/2023. O pulso posterior é um evento distinto."
      },
      "documentaryStages": [
        {
          "label": "Tabela 5 do SAH-Pomba 2024 (SGB)",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/24903/1/relatorio_anual_2024_sah_pomba.pdf#page=17",
          "stageCm": 428
        },
        {
          "label": "Relatório da Mancha (SGB)",
          "url": "https://rigeo.sgb.gov.br/bitstream/doc/25035/1/relatorio_sa_padua.pdf#page=12",
          "stageCm": 431
        }
      ]
    },
    {
      "id": "HIST-2023-01-21",
      "title": "Pulso hidrológico de fim de janeiro de 2023",
      "start": "2023-01-21",
      "end": "2023-01-27",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "flatline",
          "hasVerifiedMeasurement": false
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": []
    },
    {
      "id": "HIST-2025-12-17",
      "title": "Pulso hidrológico de dezembro de 2025",
      "start": "2025-12-17",
      "end": "2025-12-19",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": []
    },
    {
      "id": "HIST-2026-02-05",
      "title": "Pulso hidrológico do início de fevereiro de 2026",
      "start": "2026-02-05",
      "end": "2026-02-11",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": []
    },
    {
      "id": "HIST-2026-02-25",
      "title": "Enchente urbana de fevereiro–março de 2026",
      "start": "2026-02-25",
      "end": "2026-03-02",
      "classification": "documented_urban_flood",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "INEA-213042120",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": [
        {
          "id": "PROV-DECRETO-025-2026",
          "label": "Prefeitura · Decreto Municipal nº 025/2026",
          "url": "https://www.santoantoniodepadua.rj.gov.br/portal/arquivo/2/2026/03_marco/decreto_no_025-26_-__declara_situacao_de_emergencia_-_inundacao_180_dias.pdf.pdf"
        }
      ]
    },
    {
      "id": "HIST-2026-03-14",
      "title": "Pulso hidrológico de meados de março de 2026",
      "start": "2026-03-14",
      "end": "2026-03-15",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": []
    },
    {
      "id": "HIST-2026-03-21",
      "title": "Pulso hidrológico do fim de março de 2026",
      "start": "2026-03-21",
      "end": "2026-03-23",
      "classification": "elevated_hydrological_event",
      "stations": [
        {
          "stationId": "RHN-58790002",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58788600",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        },
        {
          "stationId": "RHN-58770000",
          "status": "reviewed",
          "hasVerifiedMeasurement": true
        }
      ],
      "references": []
    }
  ]
};
