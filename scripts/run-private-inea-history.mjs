import { createHash } from "node:crypto";
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import next from "next";

const HOST = "127.0.0.1";
const PORT = 3177;
const AUTHORITY = `${HOST}:${PORT}`;
const ORIGIN = `http://${AUTHORITY}`;
const PATH = "/__private/inea/ponte";
const SOURCE_SHA = "d22f574fc704832570912411288eb7c3f0a3584ecbf6364c5de8c1c97f009d43";

function privatePath(path) {
  const resolved = realpathSync(path);
  for (let directory = resolved; ; directory = dirname(directory)) {
    if (existsSync(resolve(directory, ".git"))) throw new Error("Use uma pasta local fora do Git.");
    if (dirname(directory) === directory) return resolved;
  }
}

const [databasePath, expected] = process.argv.slice(2);
if (process.env.FLOODSIM_PRIVATE_INEA !== "1" || !databasePath || !isAbsolute(databasePath) ||
    !/^[0-9a-f]{64}$/i.test(expected ?? "")) {
  throw new Error("Ative explicitamente o modo privado e informe caminho absoluto e SHA-256 do SQLite.");
}
const directory = privatePath(process.cwd());
const source = privatePath(databasePath);
const hash = createHash("sha256");
for await (const bytes of createReadStream(source)) hash.update(bytes);
if (hash.digest("hex") !== expected.toLowerCase()) throw new Error("Digest do SQLite divergente.");

const db = new DatabaseSync(source, { readOnly: true, allowExtension: false });
db.exec("PRAGMA trusted_schema = OFF");
const provenance = Object.fromEntries(db.prepare("SELECT key, value FROM provenance").all()
  .map(({ key, value }) => [key, value]));
if (provenance.classification !== "private_inea_archive" || provenance.station_id !== "INEA-BE7176FE" ||
    provenance.unit_normalized !== "cm" || provenance.source_sha256 !== SOURCE_SHA ||
    provenance.parser_version !== "inea-archive-xlsx-v1") {
  throw new Error("Origem do banco local incompatível com a série de Ponte verificada.");
}

const coverage = db.prepare(`
  SELECT min(timestamp_utc) AS first, max(timestamp_utc) AS last
  FROM source_rows WHERE timestamp_utc IS NOT NULL AND clock_rule = 'utc_archive'
    AND (level_raw_cm IS NOT NULL OR level_corrected_cm IS NOT NULL)
`).get();
if (!coverage.first || !coverage.last) throw new Error("Série UTC indisponível.");
const dayRows = db.prepare(`
  SELECT timestamp_utc AS time, level_raw_cm AS raw, level_corrected_cm AS corrected, quality, origin, conflict
  FROM normalized WHERE timestamp_utc >= ? AND timestamp_utc < ? AND clock_rule = 'utc_archive'
  ORDER BY timestamp_utc LIMIT 513
`);

function send(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function serveArchive(request, response, url) {
  if (request.method !== "GET" || request.headers["x-floodsim-private"] !== "ponte" ||
      (request.headers.origin && request.headers.origin !== ORIGIN) ||
      ![undefined, "same-origin"].includes(request.headers["sec-fetch-site"])) {
    return send(response, 404, { error: "not_found" });
  }
  const date = url.searchParams.get("date") ?? coverage.last.slice(0, 10);
  const instant = new Date(date + "T00:00:00Z");
  if ([...url.searchParams.keys()].some(key => key !== "date") ||
      url.searchParams.getAll("date").length > 1 || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== date ||
      date < coverage.first.slice(0, 10) || date > coverage.last.slice(0, 10)) {
    return send(response, 400, { error: "invalid_date" });
  }
  const end = new Date(instant.getTime() + 86_400_000).toISOString();
  const rows = dayRows.all(instant.toISOString().slice(0, 19) + "Z", end.slice(0, 19) + "Z");
  if (rows.length > 512) return send(response, 422, { error: "too_many_rows" });
  return send(response, 200, { station: "INEA-BE7176FE", source: "INEA · acervo telemétrico",
    coverage, date, unit: "cm", rows });
}

process.env.FLOODSIM_ENABLE_LIVE_INEA = "false";
delete process.env.FLOODSIM_ANA_MODE;
process.env.NEXT_TELEMETRY_DISABLED = "1";
const app = next({ dev: false, dir: directory, hostname: HOST, port: PORT });
await app.prepare();
const handle = app.getRequestHandler();
const server = createServer((request, response) => {
  if (request.socket.localAddress !== HOST || request.socket.remoteAddress !== HOST ||
      request.headers.host !== AUTHORITY || !request.url?.startsWith("/") ||
      request.url.startsWith("//") || request.url.startsWith("/\\")) {
    return send(response, 404, { error: "not_found" });
  }
  const url = new URL(request.url, ORIGIN);
  if (url.pathname === PATH) {
    try {
      return serveArchive(request, response, url);
    } catch {
      return send(response, 503, { error: "archive_unavailable" });
    }
  }
  if (url.pathname === "/api/sgb/flood") return send(response, 503, { error: "local_only" });
  response.setHeader("Content-Security-Policy", "connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:");
  void handle(request, response).catch(() => {
    if (response.headersSent) response.destroy();
    else send(response, 500, { error: "app_unavailable" });
  });
});
server.once("close", () => db.close());
server.listen(PORT, HOST, () => console.log(`Histórico privado em ${ORIGIN}`));
