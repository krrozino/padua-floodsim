"use client";

import { useEffect, useState } from "react";

type StationSummary = {
  station: string;
  label: string;
  coverage: { first: string; last: string };
  unresolvedCount: number;
};

type ArchiveDay = {
  station: string;
  label: string;
  source: string;
  clockNote: string;
  unresolvedCount: number;
  coverage: { first: string; last: string };
  date: string;
  unit: "cm";
  stations: StationSummary[];
  rows: { time: string; raw: number | null; corrected: number | null;
    quality: string | null; origin: string | null; conflict: number }[];
};

const stage = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 6 });
const countFormat = new Intl.NumberFormat("pt-BR");
const renderStage = (value: number | null) => value === null ? "—" : stage.format(value);

export function PrivateIneaHistory() {
  const [day, setDay] = useState<ArchiveDay>();
  const [stations, setStations] = useState<StationSummary[]>([]);
  const [station, setStation] = useState("");
  const [date, setDate] = useState("");
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (window.location.origin !== "http://127.0.0.1:3177") return;
    const controller = new AbortController();
    setUnavailable(false);
    const params = new URLSearchParams();
    if (station) params.set("station", station);
    if (date) params.set("date", date);
    const query = params.toString();
    fetch(`/__private/inea/archive${query ? `?${query}` : ""}`, {
      headers: { "X-FloodSim-Private": "inea-archive" }, cache: "no-store", signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error("Dia indisponível");
      const data: ArchiveDay = await response.json();
      if (!controller.signal.aborted && data.unit === "cm" && Array.isArray(data.stations)) {
        setDay(data);
        setStations(data.stations);
        setUnavailable(false);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setUnavailable(true);
    });
    return () => controller.abort();
  }, [station, date]);

  if (!day) return null;
  const activeStation = station || day.station;
  const stationPending = !!station && day.station !== station;
  const loading = stationPending || (!!date && day.date !== date);
  const hideStationDetails = unavailable || stationPending;
  const visible = unavailable || loading ? [] : day.rows;

  return (
    <article className="card history-stations-audit-card" aria-labelledby="private-inea-title">
      <h3 id="private-inea-title">INEA · Histórico privado</h3>
      {!hideStationDetails && (
        <>
          <p>{day.source} · Estação {day.station} ({day.label}) · Cota em {day.unit}</p>
          <p>Período UTC com nível numérico de <time>{day.coverage.first}</time> a <time>{day.coverage.last}</time>.</p>
          <p>{day.clockNote}{day.unresolvedCount > 0 ? ` (${countFormat.format(day.unresolvedCount)} registros excluídos da série UTC.)` : ""}</p>
          <p>Régua própria do INEA, com referência vertical pendente de confirmação. Sem associação à série ANA ou ao mapa.</p>
        </>
      )}
      <div>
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
              {item.label} ({item.station})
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
            />
          </>
        )}
      </div>
      {unavailable ? <p role="status">Recorte privado indisponível.</p> :
        loading ? <p role="status">Carregando recorte.</p> :
          visible.length === 0 ? <p role="status">Lacuna: nenhum carimbo UTC neste dia.</p> : (
            <div className="table-scroll">
              <table className="stages-table">
                <caption>Níveis de {day.label} ({day.station}) em {day.date} UTC</caption>
                <thead><tr>
                  <th scope="col">Hora UTC</th><th scope="col">Bruto (cm)</th>
                  <th scope="col">Corrigido (cm)</th><th scope="col">Qualidade e lacunas</th>
                </tr></thead>
                <tbody>{visible.map(({ time, raw, corrected, quality, origin, conflict }, index) => {
                  const prior = visible[index - 1]?.time;
                  const gap = prior && Date.parse(time) - Date.parse(prior) > 900_000;
                  return <tr key={time}>
                    <th scope="row"><time dateTime={time}>{time.slice(11, 19)}</time></th>
                    <td>{renderStage(raw)}</td><td>{renderStage(corrected)}</td>
                    <td>{gap && <span>Lacuna entre carimbos. </span>}
                      {conflict ? "Duplicatas conflitantes" : raw === null && corrected === null
                        ? "Lacuna: sem cota" : quality ?? origin ?? "Sem classificação declarada"}</td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          )}
    </article>
  );
}
