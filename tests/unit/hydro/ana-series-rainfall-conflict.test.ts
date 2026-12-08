import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAnaSeries } from "../../../lib/hydro/anaSeries.ts";

test("normalizeAnaSeries produces order-independent rainfall output when same-timestamp conflicting rows differ in windowMinutes or coverageKnown", () => {
  const retrievedAt = new Date("2026-06-05T15:30:00.000Z");
  const rows = [
    {
      codigoestacao: "58790002",
      Data_Hora_Medicao: "2026-06-05 12:00:00",
      Data_Atualizacao: "2026-06-05 12:05:00",
      Cota_Adotada: "175",
      Cota_Adotada_Status: "0",
      Chuva_Adotada: "12.4",
      Chuva_Janela_Minutos: 15,
      Chuva_Cobertura_Conhecida: true,
    },
    {
      codigoestacao: "58790002",
      Data_Hora_Medicao: "2026-06-05 12:00:00",
      Data_Atualizacao: "2026-06-05 12:05:00",
      Cota_Adotada: "175",
      Cota_Adotada_Status: "0",
      Chuva_Adotada: "5.0",
      Chuva_Janela_Minutos: 60,
      Chuva_Cobertura_Conhecida: false,
    },
  ];

  const forward = normalizeAnaSeries(
    { status: "OK", code: 200, items: rows },
    retrievedAt,
    "-03:00",
    "observed",
    { endpointKind: "adotada" },
  );
  const reversed = normalizeAnaSeries(
    { status: "OK", code: 200, items: [...rows].reverse() },
    retrievedAt,
    "-03:00",
    "observed",
    { endpointKind: "adotada" },
  );

  assert.equal(forward.rainfall?.rainMm, null);
  assert.equal(reversed.rainfall?.rainMm, null);
  assert.deepEqual(forward.rainfall?.qualityFlags, ["conflicting_rainfall"]);
  assert.deepEqual(reversed, forward);
});
