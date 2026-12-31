"use client";

import { useEffect, useMemo, useState } from "react";
import {
  prepareHydrograph,
  type RawHydrographPoint,
} from "@/lib/history/hydrographCore";
import type { ExportProvenanceInput } from "@/lib/history/exportFormats";
import { HistoricalHydrographViewer } from "./HistoricalHydrographViewer";

type VerificationFilter = "all" | "verified" | "unverified";

type StationSummary = {
  station: string;
  label: string;
  anaFluCrossReference?: string;
  coverage: { first: string; last: string };
  unresolvedCount: number;
  classification?: "private_inea_archive" | "synthetic_fixture";
};

type ArchiveRow = {
  time: string;
  raw: number | null;
  corrected: number | null;
  quality: string | null;
  origin: string | null;
  conflict: number;
  clockRule?: string;
  verificationState?: "verified" | "unverified";
};

type ArchiveDay = {
  station: string;
  label: string;
  anaFluCrossReference?: string;
  source: string;
  classification?: "private_inea_archive" | "synthetic_fixture";
  authorizationStatus?: "blocked_authorization" | "synthetic";
  crosswalkValidated?: false;
  clockNote: string;
  unresolvedCount: number;
  yearMismatchCount?: number | null;
  coverage: { first: string; last: string };
  date: string;
  verification?: VerificationFilter;
  unit: "cm";
  stations: StationSummary[];
  summary?: {
    totalRows: number;
    verifiedRows: number;
    unverifiedRows: number;
    conflictRows: number;
    missingLevelRows: number;
    gapCount: number;
    minStageCm: number | null;
    maxStageCm: number | null;
  };
  rows: ArchiveRow[];
};

const stage = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 6 });
const countFormat = new Intl.NumberFormat("pt-BR");
const renderStage = (value: number | null) =>
  value === null ? "—" : stage.format(value);

function mapRowQualityFlag(row: ArchiveRow): RawHydrographPoint["qualityFlag"] {
  if (row.conflict > 0) return "suspect";
  const effective = row.corrected ?? row.raw;
  if (effective === null) return "missing";
  const quality = (row.quality ?? row.origin ?? "").toLowerCase();
  if (quality === "suspeito" || quality === "invalidado" || row.verificationState !== "verified") return "suspect";
  if (quality === "ajustado" || quality === "consolidado") return "adjusted";
  return "valid";
}

function formatClockRuleLabel(rule: string | undefined): string {
  switch (rule) {
    case "local_brt_to_utc":
      return "Local BRT (UTC−3) → UTC";
    case "local_brst_to_utc":
      return "Local BRST (UTC−2) → UTC";
    case "utc_archive":
      return "UTC oficial";
    default:
      return rule ?? "UTC";
  }
}

export function PrivateIneaHistory() {
  const [day, setDay] = useState<ArchiveDay>();
  const [stations, setStations] = useState<StationSummary[]>([]);
  const [station, setStation] = useState("");
  const [date, setDate] = useState("");
  const [verification, setVerification] = useState<VerificationFilter>("all");
  const [unavailable, setUnavailable] = useState(false);
  const [pinned, setPinned] = useState<{
    graph: Extract<ReturnType<typeof prepareHydrograph>, {status: "ready"}>;
    provenance: ExportProvenanceInput;
  }>();

  useEffect(() => {
    if (window.location.origin !== "http://127.0.0.1:3177") return;
    const controller = new AbortController();
    setUnavailable(false);
    const params = new URLSearchParams();
    if (station) params.set("station", station);
    if (date) params.set("date", date);
    if (verification !== "all") params.set("verification", verification);
    const query = params.toString();
    fetch(`/__private/inea/archive${query ? `?${query}` : ""}`, {
      headers: { "X-FloodSim-Private": "inea-archive" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Dia indisponível");
        const data: ArchiveDay = await response.json();
        if (controller.signal.aborted) return;
        const consistentRights =
          (data.classification === "private_inea_archive" && data.authorizationStatus === "blocked_authorization") ||
          (data.classification === "synthetic_fixture" && data.authorizationStatus === "synthetic");
        if (!consistentRights || data.crosswalkValidated !== false || data.unit !== "cm" ||
            (data.station !== "INEA-213042120" && data.station !== "INEA-BE7176FE") ||
            (station && station !== data.station) || (date && date !== data.date) ||
            data.verification !== verification || !Array.isArray(data.stations) ||
            !Array.isArray(data.rows)) throw new Error("Recorte incompatível");
        setDay(data);
        setStations(data.stations);
        setUnavailable(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setUnavailable(true);
      });
    return () => controller.abort();
  }, [station, date, verification]);

  const activeStation = station || day?.station || "";
  const stationPending = Boolean(station && day?.station !== station);
  const datePending = Boolean(date && day?.date !== date);
  const verificationPending = Boolean(
    day && (day.verification ?? "all") !== verification,
  );
  const loading = stationPending || datePending || verificationPending;
  const hideStationDetails = stationPending;
  const visible = useMemo(
    () => (unavailable || loading || !day ? [] : day.rows),
    [unavailable, loading, day],
  );

  const hydrograph = useMemo(() => {
    if (!day || visible.length === 0 ||
        (day.station !== "INEA-BE7176FE" && day.station !== "INEA-213042120")) return null;
    const rawPoints: RawHydrographPoint[] = visible.map((row) => ({
      timestampUtc: row.time,
      stageCm: row.conflict > 0 ? null : (row.corrected ?? row.raw),
      unresolved: row.conflict > 0,
      qualityFlag: mapRowQualityFlag(row),
    }));
    const result = prepareHydrograph(rawPoints, {
      stationId: day.station,
      stationName: `${day.label} (${day.station}${day.anaFluCrossReference ? ` · ref. ANA ${day.anaFluCrossReference}` : ""})`,
      nativeStageUnit: "cm",
      nominalCadenceMinutes: 15,
      retrospectiveThresholds: [],
    });
    return day.classification === "synthetic_fixture" && result.status === "ready"
      ? { ...result, synthetic: true as const } : result;
  }, [day, visible]);

  if (!day) return unavailable ? <p role="status">Acervo privado indisponível.</p> : null;

  const isSynthetic = day.classification === "synthetic_fixture";
  const provenance: ExportProvenanceInput = {
    datasetId: `private-inea-${day.station.toLowerCase()}-${day.date}`,
    title: `${day.label} (${day.station}) — ${day.date} UTC · ${day.verification}`,
    stationId: day.station,
    stationName: day.label,
    source: day.source,
    classification: isSynthetic ? "synthetic" : "processed",
    authorizationStatus: isSynthetic ? "synthetic" : "blocked_authorization",
    unit: day.unit,
    timezone: "UTC",
    sourceOffset: day.clockNote,
    crosswalkValidated: false,
    datumContinuityVerified: false,
  };

  return (
    <article
      className="card history-stations-audit-card"
      aria-labelledby="private-inea-title"
    >
      <h3 id="private-inea-title">
        INEA · Histórico privado{" "}
        {isSynthetic
          ? "(Fixture sintética identificada)"
          : "(Acervo local restrito)"}
      </h3>
      {!hideStationDetails && (
        <>
          <p>
            {day.source} · Estação {day.station} ({day.label})
            {day.anaFluCrossReference
              ? ` · Ref. cruzada fluviométrica ANA ${day.anaFluCrossReference}`
              : ""}{" "}
            · Cota em {day.unit}
          </p>
          <p>
            Período UTC com nível numérico de <time>{day.coverage.first}</time>{" "}
            a <time>{day.coverage.last}</time>.
          </p>
          <p>
            {day.clockNote}
            {day.unresolvedCount > 0
              ? ` (${countFormat.format(day.unresolvedCount)} registros excluídos da série UTC.)`
              : ""}
          </p>
          {day.yearMismatchCount != null && day.yearMismatchCount > 0 && (
            <p className="history-obs-note">
              No acervo desta estação, {countFormat.format(day.yearMismatchCount)} registros têm ano
              diferente do indicado pela aba de origem. A divergência ainda precisa de revisão.
              O filtro de verificação de nível não certifica a data.
            </p>
          )}
          <p>
            Régua própria do INEA, com referência vertical pendente de
            confirmação (<code>crosswalkValidated: false</code>). Sem
            associação à série ANA ou ao mapa SGB.
          </p>
        </>
      )}
      <div className="hydrograph-interval-controls">
        <label htmlFor="private-inea-station">Estação INEA</label>{" "}
        <select
          id="private-inea-station"
          value={activeStation}
          onChange={(event) => {
            setStation(event.target.value);
            setDate("");
          }}
        >
          {stations.map((item) => (
            <option key={item.station} value={item.station}>
              {item.label} ({item.station}
              {item.anaFluCrossReference
                ? ` / ANA ${item.anaFluCrossReference}`
                : ""}
              )
            </option>
          ))}
        </select>
        {!hideStationDetails && (
          <>
            {" "}
            <label htmlFor="private-inea-date">Dia em UTC</label>{" "}
            <input
              id="private-inea-date"
              type="date"
              value={date || day.date}
              min={day.coverage.first.slice(0, 10)}
              max={day.coverage.last.slice(0, 10)}
              onChange={(event) => setDate(event.target.value)}
            />{" "}
            <label htmlFor="private-inea-verification">Verificação</label>{" "}
            <select
              id="private-inea-verification"
              value={verification}
              onChange={(event) =>
                setVerification(event.target.value as VerificationFilter)
              }
            >
              <option value="all">Todas as séries</option>
              <option value="verified">Somente verificadas</option>
              <option value="unverified">Somente em verificação</option>
            </select>
          </>
        )}
      </div>

      {!hideStationDetails && !unavailable && day.summary && !loading && (
        <p className="history-obs-note">
          <strong>Resumo da janela ({day.date} UTC):</strong>{" "}
          {countFormat.format(day.summary.totalRows)} carimbo(s) ·{" "}
          {countFormat.format(day.summary.verifiedRows)} verificada(s) ·{" "}
          {countFormat.format(day.summary.unverifiedRows)} em verificação ·{" "}
          {countFormat.format(day.summary.gapCount)} lacuna(s) &gt; 15 min ·{" "}
          {countFormat.format(day.summary.conflictRows)} conflito(s)
          {day.summary.minStageCm !== null && day.summary.maxStageCm !== null
            ? ` · Mín ${renderStage(day.summary.minStageCm)} cm / Máx ${renderStage(day.summary.maxStageCm)} cm em leituras verificadas sem conflito`
            : ""}
        </p>
      )}

      {pinned && pinned.provenance.classification === provenance.classification && (
        <section>
          <strong>Recorte fixado · {pinned.provenance.title}</strong>
          <p>Escolha outro dia ou estação para comparar os recortes com eixos independentes. A continuidade das réguas não foi verificada.</p>
          <button type="button" className="stage-chip" onClick={() => setPinned(undefined)}>Remover recorte fixado</button>
          <HistoricalHydrographViewer hydrograph={pinned.graph} exportProvenance={pinned.provenance} />
        </section>
      )}
      {unavailable ? (
        <p role="status">Recorte privado indisponível.</p>
      ) : loading ? (
        <p role="status">Carregando recorte.</p>
      ) : visible.length === 0 ? (
        <p role="status">
          Lacuna: nenhum carimbo UTC neste dia para o filtro selecionado.
        </p>
      ) : (
        <>
          {hydrograph?.status === "ready" && (
            <>
              <button type="button" className="stage-chip" onClick={() => setPinned({graph: hydrograph, provenance})}>
                Fixar dia para comparar
              </button>
              <HistoricalHydrographViewer hydrograph={hydrograph} exportProvenance={provenance} />
            </>
          )}
          {hydrograph?.status === "unavailable" && <p role="status">{hydrograph.message}</p>}
          <div className="table-scroll">
            <table className="stages-table">
              <caption>
                Níveis de {day.label} ({day.station}) em {day.date} UTC
              </caption>
              <thead>
                <tr>
                  <th scope="col">Hora UTC</th>
                  <th scope="col">Bruto (cm)</th>
                  <th scope="col">Corrigido (cm)</th>
                  <th scope="col">Relógio</th>
                  <th scope="col">Série</th>
                  <th scope="col">Qualidade e lacunas</th>
                </tr>
              </thead>
              <tbody>
                {visible.map(
                  (
                    {
                      time,
                      raw,
                      corrected,
                      quality,
                      origin,
                      conflict,
                      clockRule,
                      verificationState,
                    },
                    index,
                  ) => {
                    const prior = visible[index - 1]?.time;
                    const gap =
                      prior && Date.parse(time) - Date.parse(prior) > 900_000;
                    const stateLabel =
                      verificationState === "verified"
                        ? "Verificada"
                        : "Em verificação";
                    return (
                      <tr key={time}>
                        <th scope="row">
                          <time dateTime={time}>{time.slice(11, 19)}</time>
                        </th>
                        <td>{renderStage(raw)}</td>
                        <td>{renderStage(corrected)}</td>
                        <td>{formatClockRuleLabel(clockRule)}</td>
                        <td>{stateLabel}</td>
                        <td>
                          {gap && <span>Lacuna entre carimbos. </span>}
                          {conflict
                            ? "Duplicatas conflitantes"
                            : raw === null && corrected === null
                              ? "Lacuna: sem cota"
                              : (quality ??
                                origin ??
                                "Sem classificação declarada")}
                        </td>
                      </tr>
                    );
                  },
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </article>
  );
}
