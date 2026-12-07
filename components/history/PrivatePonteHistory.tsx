"use client";

import { useEffect, useState } from "react";

type ArchiveDay = {
  station: "INEA-BE7176FE";
  source: string;
  coverage: { first: string; last: string };
  date: string;
  unit: "cm";
  rows: { time: string; raw: number | null; corrected: number | null;
    quality: string | null; origin: string | null; conflict: number }[];
};

const stage = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 6 });
const renderStage = (value: number | null) => value === null ? "—" : stage.format(value);

export function PrivatePonteHistory() {
  const [day, setDay] = useState<ArchiveDay>();
  const [date, setDate] = useState("");
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (window.location.origin !== "http://127.0.0.1:3177") return;
    const controller = new AbortController();
    const query = date ? `?date=${encodeURIComponent(date)}` : "";
    fetch(`/__private/inea/ponte${query}`, {
      headers: { "X-FloodSim-Private": "ponte" }, cache: "no-store", signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error("Dia indisponível");
      const data: ArchiveDay = await response.json();
      if (!controller.signal.aborted && data.station === "INEA-BE7176FE" && data.unit === "cm") {
        setDay(data);
        setUnavailable(false);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setUnavailable(true);
    });
    return () => controller.abort();
  }, [date]);

  if (!day) return null;
  const visible = unavailable || (!!date && day.date !== date) ? [] : day.rows;
  return (
    <article className="card history-stations-audit-card" aria-labelledby="private-ponte-title">
      <h3 id="private-ponte-title">Ponte Paraoquena · Histórico privado</h3>
      <p>{day.source} · Estação {day.station} · Cota em {day.unit}</p>
      <p>Período UTC com nível numérico de <time>{day.coverage.first}</time> a <time>{day.coverage.last}</time>.</p>
      <p>Régua própria do INEA, com referência vertical pendente de confirmação. Sem associação à série ANA ou ao mapa.</p>
      <label htmlFor="private-ponte-date">Dia em UTC</label>{" "}
      <input id="private-ponte-date" type="date" value={date || day.date}
        min={day.coverage.first.slice(0, 10)} max={day.coverage.last.slice(0, 10)}
        onChange={(event) => setDate(event.target.value)} />
      {unavailable ? <p role="status">Recorte privado indisponível.</p> :
        date && day.date !== date ? <p role="status">Carregando recorte.</p> :
          visible.length === 0 ? <p role="status">Lacuna: nenhum carimbo UTC neste dia.</p> : (
            <div className="table-scroll">
              <table className="stages-table">
                <caption>Níveis de Ponte Paraoquena em {day.date} UTC</caption>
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
