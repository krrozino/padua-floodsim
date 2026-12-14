import { createServer } from "node:http";
import next from "next";
import {
  assertPathOutsideGit,
  openPrivateIneaArchiveSet,
  queryPrivateIneaArchive,
} from "../lib/history/privateIneaArchive.ts";

const HOST = "127.0.0.1";
const PORT = 3177;
const AUTHORITY = `${HOST}:${PORT}`;
const ORIGIN = `http://${AUTHORITY}`;
const PATH = "/__private/inea/archive";

const rawArgs = process.argv.slice(2);
const allowSyntheticFixture = rawArgs.includes("--synthetic-fixture");
const args = rawArgs.filter((arg) => arg !== "--synthetic-fixture");

if (
  process.env.FLOODSIM_PRIVATE_INEA !== "1" ||
  args.length < 2 ||
  args.length % 2 !== 0
) {
  throw new Error(
    "Ative explicitamente o modo privado (FLOODSIM_PRIVATE_INEA=1) e informe pares de caminho absoluto e SHA-256 do SQLite.",
  );
}

const pairs = [];
for (let index = 0; index < args.length; index += 2) {
  pairs.push({
    databasePath: args[index],
    expectedSha256: args[index + 1],
  });
}

const directory = assertPathOutsideGit(process.cwd());
const stations = await openPrivateIneaArchiveSet({
  pairs,
  allowSyntheticFixture,
});

function send(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function serveArchive(request, response, url) {
  if (
    request.method !== "GET" ||
    request.headers["x-floodsim-private"] !== "inea-archive" ||
    (request.headers.origin && request.headers.origin !== ORIGIN) ||
    ![undefined, "same-origin"].includes(request.headers["sec-fetch-site"])
  ) {
    return send(response, 404, { error: "not_found" });
  }
  const result = queryPrivateIneaArchive(stations, url.searchParams);
  return send(response, result.status, result.body);
}

process.env.FLOODSIM_ENABLE_LIVE_INEA = "false";
delete process.env.FLOODSIM_ANA_MODE;
process.env.NEXT_TELEMETRY_DISABLED = "1";
const app = next({ dev: false, dir: directory, hostname: HOST, port: PORT });
await app.prepare();
const handle = app.getRequestHandler();
const server = createServer((request, response) => {
  if (
    request.socket.localAddress !== HOST ||
    request.socket.remoteAddress !== HOST ||
    request.headers.host !== AUTHORITY ||
    !request.url?.startsWith("/") ||
    request.url.startsWith("//") ||
    request.url.startsWith("/\\")
  ) {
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
  if (url.pathname === "/api/sgb/flood") {
    return send(response, 503, { error: "local_only" });
  }
  response.setHeader(
    "Content-Security-Policy",
    "connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:",
  );
  void handle(request, response).catch(() => {
    if (response.headersSent) response.destroy();
    else send(response, 500, { error: "app_unavailable" });
  });
});
server.once("close", () => {
  for (const entry of stations.values()) entry.db.close();
});
server.listen(PORT, HOST, () =>
  console.log(
    `Histórico privado INEA em ${ORIGIN}${allowSyntheticFixture ? " (modo fixture sintética identificada)" : ""}`,
  ),
);
