"use client";

import { useRef, useState, type ChangeEvent } from "react";
import { HistoricalHydrographViewer } from "@/components/history/HistoricalHydrographViewer";
import {
  MAX_ANA_DEMO_FILE_BYTES,
  readAnaDemoHydrograph,
} from "@/lib/history/anaDemo";
import type { PreparedHydrographResult } from "@/lib/history/hydrographCore";

type DemoState =
  | { status: "empty" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | Extract<PreparedHydrographResult, { status: "ready" }>;

export function AnaDemoPanel() {
  const [state, setState] = useState<DemoState>({ status: "empty" });
  const selection = useRef(0);

  async function readFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;

    const current = ++selection.current;
    if (file.size > MAX_ANA_DEMO_FILE_BYTES) {
      setState({
        status: "error",
        message: "O arquivo de teste deve ter até 256 KiB.",
      });
      return;
    }

    setState({ status: "loading" });
    try {
      const result = readAnaDemoHydrograph(await file.text());
      if (current !== selection.current) return;
      setState(
        result.status === "ready"
          ? result
          : { status: "error", message: result.message },
      );
    } catch (error) {
      if (current !== selection.current) return;
      let message = "Não foi possível ler o arquivo.";
      if (error instanceof SyntaxError) {
        message = "O arquivo selecionado não é um JSON válido.";
      } else if (error instanceof Error) {
        message = error.message;
      }
      setState({ status: "error", message });
    }
  }

  return (
    <details className="card history-stations-audit-card history-synthetic-demo-card">
      <summary>Reproduzir série sintética no Histórico</summary>
      <p className="section-lead history-sublead">
        Selecione o JSON sintético do importador ou do piloto Rio Agora para
        reproduzir um recorte de até 24 horas de Pádua II (58790002). O arquivo
        é lido no navegador. As cotas são sintéticas e independentes dos
        limiares oficiais e do mapa.
      </p>
      <div className="history-synthetic-file-box">
        <label htmlFor="ana-demo-file">Arquivo JSON sintético da ANA</label>{" "}
        <input
          id="ana-demo-file"
          type="file"
          accept=".json,application/json"
          onChange={readFile}
        />
        {state.status === "loading" && <output>Lendo o arquivo de teste…</output>}
        {state.status === "error" && <p role="alert">{state.message}</p>}
      </div>
      {state.status === "ready" && (
        <HistoricalHydrographViewer hydrograph={state} />
      )}
    </details>
  );
}
