// node scripts/build-hydro-host.mjs <new-external-directory> [--verify-source|--verify-build]
// Run from the reviewed checkout. Never stage from a built tree or deploy the checkout itself.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repository = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const manifestName = "hydro-host-inputs.json";
const fixture = "tests/fixtures/hydro/ana-58790002-synthetic.json";
const routes = ["history/local-series", "hydro/diagnostics", "hydro/observations", "hydro/series",
  "internal/ana-collect", "sgb/flood"];
const modules = (dir, ext, names) => names.trim().split(/\s+/).map(name => dir + "/" + name + "." + ext);
const allowed = [
  "package.json", "package-lock.json", "tsconfig.json", "postcss.config.mjs", "vercel.json",
  "CITATION.cff", "NOTICE.md", "scripts/sync-maplibre.mjs", fixture,
  "app/globals.css", "app/layout.tsx", "app/page.tsx",
  ...routes.map(route => "app/api/" + route + "/route.ts"),
  ...modules("components/dashboard", "tsx", "CompactScenarioControls FloodDashboard LocationQueryCard MethodologyModal PlatformSections ScenarioAreaChart ScenarioComparisonCard"),
  ...modules("components/history", "tsx", "AnaDemoPanel EventComparisonPanel EventDetailPanel FloodHistorySection HistoricalHydrographViewer HistoricalSeriesPanel"),
  ...modules("components/monitoring", "tsx", "AnaRiverCard HydroMonitoringCard RioAgoraChart"),
  "components/monitoring/RioAgora.module.css", "components/map/FloodMap.tsx",
  ...modules("lib/history", "ts", "anaDemo exportFormats historicalSeries hydrographCore hydrographTypes normalize publicHistory publicHistoryDownload publicHistorySnapshot"),
  ...modules("lib/hydro", "ts", "anaArchive anaContract anaPostgresStore anaRuntimeCache anaScheduleCollector anaScheduleCoordinator anaSeries anaSharedCollector anaSnapshot anaSynthetic contract httpPolicy hydroRights ineaParser liveMetrics monitoringState normalize providers/anaAdapter readPolicy seriesContract seriesQuery stationRegistry stations temporalContract useHydroMonitoring windowMetrics"),
  ...modules("lib/sgb", "ts", "area areaCatalog compare crossStageQuery flood location stages useCrossStagePointQuery useSgbFlood"),
].sort();

const historicalIds = [
  "2012-01-04", "2020-01-25", "2020-02-13", "2020-02-28", "2022-01-08", "2022-02-04",
  "2023-01-08", "2023-01-21", "2025-12-17", "2026-02-05", "2026-02-25", "2026-03-14", "2026-03-21",
].map(date => "HIST-" + date);
const privateMarkers = /ARCHIVE_SENTINEL|candidateEventId|coverage_pct|available_records|drive\.google|\.xlsx\b|370\/395|81,08%|6,314 m|5,238 m|370,75 h|Tiago Vieira|peakStageCm|peakTimestamp|peakDischargeM3s|photoAttribution|historicalCatalog|candidate_events|projectPublicHistory|periodAggregateNote|sourceArchiveSha256|privateInea|__private\/inea|localHistoricalLoader|localArchiveCapability|FLOODSIM_LOCAL_HYDRO_DATA_DIR|readAnaSnapshot|data\/(?:raw|interim|metadata\/hydrology|processed\/hydrology)\/|scripts\/research\/|lib\/history\/data\//i;
const asJson = data => JSON.stringify(data, null, 2) + "\n";
const digest = content => createHash("sha256").update(content).digest("hex");
const slash = path => path.split(sep).join("/");

function check(ok, reason) {
  if (!ok) throw new Error("hydro-host: " + reason);
}

function within(directory, path) {
  const rel = relative(directory, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function readRegular(root, path) {
  const file = resolve(root, path);
  check(within(root, file) && lstatSync(file).isFile() && realpathSync(file) === file,
    "arquivo externo ou link recusado");
  return readFileSync(file);
}

function inspect(text, context) {
  check(!privateMarkers.test(text.replace(/[\\/]+/g, "/")), "conteúdo privado ou leitor local em " + context);
  const ids = text.match(/HIST-\d{4}-\d\d-\d\d/g) ?? [];
  check(ids.every(id => historicalIds.includes(id)), "evento fora da projeção pública");
  return ids;
}

// Guard every projection boundary. A moved or ambiguous boundary requires review.
function index(source, needle) {
  const start = source.indexOf(needle);
  check(start !== -1 && start === source.lastIndexOf(needle), "revisar limite da projeção " + needle.split("\n").at(-1));
  return start;
}

function replaceOnce(source, needle, value = "") {
  const start = index(source, needle);
  return source.slice(0, start) + value + source.slice(start + needle.length);
}

function replaceBlock(source, from, until, value = "") {
  const start = index(source, from);
  const end = index(source, until);
  check(end > start, "ordem inválida na projeção");
  return source.slice(0, start) + value + source.slice(end);
}

// Keep the original policy gates, normalized response and PostgreSQL/cache readers.
// The hosted artifact cannot reach local files even if given local environment variables.
function hostedPolicy(source) {
  let code = source.slice(index(source, 'import { Pool } from "pg";'));
  code = replaceBlock(code, "import {\n  anaSnapshotLocation,", "import { createAnaSyntheticSnapshot }",
    'import { enrichAnaReading } from "./anaSnapshot.ts";\n');
  code = replaceBlock(code, "import {\n  ANA_MAX_DAILY_QUERIES,", "import { ANA_LIVE,",
    'import { ANA_MAX_DAILY_QUERIES } from "./anaScheduleCoordinator.ts";\n');
  code = replaceOnce(code, 'import { isProcessAlive } from "./anaSnapshot.ts";\n');
  code = replaceBlock(code, "function hasLocalArchiveAvailable(", "export async function handleHydroObservationsRequest(");
  code = replaceBlock(code, "    if (isArchiveRange) {", "    let baseReading: AnaReading;",
    '    if (isArchiveRange) return { status: 503, headers: noStoreHeaders,\n' +
    '      body: { status: "unavailable", snapshot: null, observationState: "source_unavailable" } };\n\n');
  code = replaceOnce(code, "baseReading = await readAnaSnapshot(anaSnapshotLocation(env), now, { env });",
    'baseReading = { classification: "observed", status: "unavailable", snapshot: null };');
  code = replaceBlock(code, '    if (env.FLOODSIM_ANA_MODE === "synthetic" && hasLocalArchiveAvailable(env)) {',
    "    const hasValidStage = filteredSnapshot.rows.some(");
  code = replaceBlock(code, "  const localDataDir = resolveLocalDataDir(env);",
    "  return {\n    mode,\n    collectionEnabledByDefault:",
    '  const collectorStatus = mode === "disabled" ? "disabled" : "not_queried";\n');
  code = replaceBlock(code, "    dailyQueryCount: archiveStatus?.dailyQueryCount ?? 0,", "    providers: {",
    "    dailyQueryCount: null, dailyQueryCap: ANA_MAX_DAILY_QUERIES,\n" +
    "    lastRunAtUtc: null, lastSuccessAtUtc: null, lastFailureAtUtc: null, lastErrorCode: null,\n");
  return replaceBlock(code, '    countersSource: archiveStatus ? "local" : "not_queried",',
    "    officialLinks: OFFICIAL_LINKS,",
    '    countersSource: "not_queried", totalStoredObservations: null, localDataDirConfigured: false,\n');
}

function project(name, source) {
  switch (name) {
    case "package.json": {
      const pkg = JSON.parse(source);
      pkg.scripts = {
        postinstall: "node scripts/sync-maplibre.mjs",
        prebuild: "node scripts/sync-maplibre.mjs",
        build: "next build", start: "next start", typecheck: "next typegen && tsc --noEmit",
      };
      return asJson(pkg);
    }
    case "vercel.json":
      check(JSON.stringify(JSON.parse(source)) === JSON.stringify({
        $schema: "https://openapi.vercel.sh/vercel.json", framework: "nextjs",
        outputDirectory: ".next", git: { deploymentEnabled: false },
      }), "configuração Vercel não revisada");
      return source;
    case "app/page.tsx":
      return replaceOnce(
        replaceOnce(source, 'import { isLocalHistoricalArchiveEnabled } from "@/lib/history/localArchiveCapability";\n'),
        "      localSeriesAvailable={isLocalHistoricalArchiveEnabled()}\n");
    case "components/dashboard/FloodDashboard.tsx":
      return replaceOnce(
        replaceOnce(source, 'import { PrivateIneaHistory } from "@/components/history/PrivateIneaHistory";\n'),
        "            privateArchive={<PrivateIneaHistory />}\n");
    case "app/api/history/local-series/route.ts":
      // Keep the existing opaque response, never parse or echo query values.
      return 'import { NextResponse } from "next/server";\n\n' +
        source.slice(index(source, "export const runtime"), index(source, "export async function GET")) +
        "export async function GET() {\n" +
        source.slice(index(source, "  const headers ="), index(source, "  if (!isLocalHistoricalArchiveEnabled()")) +
        "  return unavailable(503);\n}\n";
    case "lib/history/normalize.ts":
      return source.slice(index(source, "const ISO_UTC_REGEX ="), index(source, "const SPACE_DATE_TIME_REGEX =")) +
        source.slice(index(source, "const saoPauloDisplay ="), index(source, "function formatBrtDateTimeParts(")) +
        source.slice(index(source, "function parseUtcMsFromGroups("), index(source, "function buildDateOnlyTimestamp("));
    case "lib/hydro/anaSnapshot.ts":
      return source.slice(index(source, "import {\n  ANA_MAX_BYTES,"), index(source, "import { createSqliteAnaSharedStore")) +
        "\n" + source.slice(index(source, "export function computeAnaStaleConsultationMs("),
          index(source, "export async function readAnaSnapshot("));
    case "lib/hydro/httpPolicy.ts":
      return hostedPolicy(source);
    default:
      return source;
  }
}

function prepare() {
  const files = new Map();
  for (const path of allowed) {
    const source = readRegular(repository, path).toString("utf8").replaceAll("\r\n", "\n");
    const text = project(path, source);
    const ids = inspect(text, path);
    check(!/node:(?:fs|sqlite)|\.sqlite\b|anaSharedStore\.ts/.test(text) || path === "scripts/sync-maplibre.mjs",
      "dependência local em " + path);
    if (path === "lib/history/publicHistorySnapshot.ts") {
      check(new Set(ids).size === historicalIds.length, "catálogo público incompleto");
    }
    if (path === "lib/sgb/stages.ts") {
      check(text.replaceAll(/\s/g, "").includes("SGB_FLOOD_LEVELS_CM=[300,325,350,375,400,425,450,475,500,525,550,]"),
        "cenários SGB inesperados");
    }
    files.set(path, text);
  }
  for (const [path, source] of files) {
    if (!/\.tsx?$/.test(path)) continue;
    for (const [, spec] of source.matchAll(/(?:from\s+|import\s*(?:\(\s*)?)["']((?:@\/|\.\.?\/)[^"']+)["']/g)) {
      const target = spec.startsWith("@/") ? spec.slice(2) : posix.join(posix.dirname(path), spec);
      check(["", ".ts", ".tsx"].some(suffix => files.has(target + suffix)), "importação ausente em " + path + " → " + spec);
    }
  }
  files.set(manifestName, asJson({
    format: "hydro-host-v1", publicEvents: historicalIds, sgbLevels: 11,
    files: [...files].map(([path, bytes]) => ({path, sha256: digest(bytes)})),
  }));
  return files;
}

function stage(root, files) {
  mkdirSync(root); // Exclusive. No merge or removal of existing work.
  for (const [path, content] of files) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    check(realpathSync(dirname(target)) === dirname(target), "diretório indireto");
    writeFileSync(target, content, { flag: "wx" });
    const epoch = new Date("2000-01-01T00:00:00Z");
    utimesSync(target, epoch, epoch);
  }
}

function inventory(root, ignore = new Set(), prefix = "", pgAliases) {
  const names = [];
  for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = posix.join(prefix, item.name);
    // Turbopack emits one hashed alias for external pg (a junction on Windows).
    // Only the alias itself may appear in traces. Inspect the real package independently.
    if (item.isSymbolicLink() && pgAliases && /^node_modules\/pg-[a-f0-9]{16}$/.test(path)) {
      const target = resolve(root, "../node_modules/pg");
      check(!pgAliases.size && lstatSync(target).isDirectory() && realpathSync(target) === target &&
        realpathSync(join(root, path)) === target, "alias pg fora do pacote");
      check(JSON.parse(readRegular(target, "package.json")).name === "pg", "pacote pg inesperado");
      for (const file of inventory(target)) {
        inspect(file, "caminho de pg");
        inspect(readRegular(target, file).toString("utf8"), "dependência pg");
      }
      pgAliases.add(join(root, path));
      continue;
    }
    check(!item.isSymbolicLink(), "links não são aceitos");
    if (ignore.has(path)) {
      check(item.isDirectory(), "diretório obrigatório");
    } else if (item.isDirectory()) {
      names.push(...inventory(root, ignore, path, pgAliases));
    } else {
      check(item.isFile(), "tipo de arquivo não suportado");
      names.push(path);
    }
  }
  return names;
}

function verify(root, files, built) {
  const generated = new Set(built ? [".next", "node_modules", "public"] : []);
  const inventoryNames = inventory(root, generated);
  for (const path of inventoryNames) {
    check(files.has(path) || (built && ["next-env.d.ts", "tsconfig.tsbuildinfo"].includes(path)),
      "arquivo inesperado no pacote");
  }
  for (const [path, content] of files) {
    check(readRegular(root, path).equals(Buffer.from(content)), "digest divergente em " + path);
  }
  const report = { inputs: files.size - 1, publicEvents: historicalIds.length, sgbLevels: 11,
    manifestSha256: digest(files.get(manifestName)) };
  return built ? { ...report, ...verifyBuild(root) } : report;
}

function inspectMap(text, path) {
  check(!path.startsWith("static/"), "source map público");
  const map = JSON.parse(text);
  check(map.version === 3, "source map inválido");
  inspect(JSON.stringify(map), "source map");
}

function verifyBuild(root) {
  const publicNames = inventory(join(root, "public"));
  check(publicNames.length === 3, "public deve conter somente o MapLibre sincronizado");
  for (const name of ["maplibre-gl-worker.mjs", "maplibre-gl-shared.mjs", "LICENSE.txt"]) {
    const source = "node_modules/maplibre-gl/" + (name.endsWith(".mjs") ? "dist/" : "") + name;
    check(readRegular(root, "public/maplibre/" + name).equals(readRegular(root, source)), "MapLibre divergente");
  }
  const next = join(root, ".next");
  const pgAliases = new Set();
  const output = inventory(next, new Set(["cache"]), "", pgAliases);
  const paths = Object.keys(JSON.parse(readRegular(next, "server/app-paths-manifest.json")));
  const expected = routes.map(route => "/api/" + route + "/route");
  const allowedPaths = new Set(["/page", "/_global-error/page", "/_not-found/page", ...expected]);
  check(paths.includes("/page") && paths.every(path => allowedPaths.has(path)) &&
    expected.every(path => paths.includes(path)), "rotas ausentes ou inesperadas");
  let traces = 0, references = 0, sourceMaps = 0, browser = 0, server = 0;
  const served = new Set();
  for (const path of output) {
    inspect(path, "nome de saída Next.js");
    const bytes = readRegular(next, path);
    const text = bytes.toString("utf8");
    const ids = inspect(text, "saída Next.js");
    if (path.startsWith("server/")) server++;
    if (path.startsWith("static/")) browser++;
    if (path.endsWith(".rsc") || path.endsWith(".html")) ids.forEach(id => served.add(id));
    if (path.endsWith(".map")) {
      sourceMaps++;
      inspectMap(text, path);
    }
    if (/\.(?:m?js|css)$/.test(path)) {
      for (const [, encoded, payload] of text.matchAll(/[#@]\s*sourceMappingURL=data:application\/json(?:;charset=[\w-]+)?(;base64)?,([^\s*]+)/gi)) {
        sourceMaps++;
        inspectMap(encoded ? Buffer.from(payload, "base64").toString("utf8") : decodeURIComponent(payload), path);
      }
    }
    if (!path.endsWith(".nft.json")) continue;
    traces++;
    const trace = JSON.parse(text);
    check(Array.isArray(trace.files), "trace inválido");
    for (const file of trace.files) {
      check(typeof file === "string" && !isAbsolute(file), "trace não relativo");
      const target = resolve(dirname(join(next, path)), file);
      const rel = slash(relative(root, target));
      check((rel.startsWith(".next/") || rel.startsWith("node_modules/") || rel === "package.json" ||
        rel === fixture) && within(root, target) && existsSync(target) &&
        (realpathSync(target) === target || (pgAliases.has(target) &&
          realpathSync(target) === join(root, "node_modules/pg"))),
        "trace fora do pacote");
      references++;
    }
  }
  check(served.size === historicalIds.length, "eventos ausentes no HTML ou RSC");
  check(traces >= routes.length && references > 0 && browser && server, "build incompleto");
  return { browser, server, traces, references, sourceMaps, pgAliases: pgAliases.size };
}

const [directory, action, ...extra] = process.argv.slice(2);
check(directory && !extra.length && [undefined, "--verify-source", "--verify-build"].includes(action),
  "informe diretório externo e opcionalmente --verify-source ou --verify-build");
const root = resolve(directory);
check(!within(repository, root) && !within(root, repository) && realpathSync(dirname(root)) === dirname(root),
  "use um diretório externo com pai existente e sem links");
const files = prepare();
if (!action) stage(root, files);
check(realpathSync(root) === root, "raiz indireta recusada");
console.log(JSON.stringify(verify(root, files, action === "--verify-build")));
