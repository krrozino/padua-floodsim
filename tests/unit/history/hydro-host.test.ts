import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/build-hydro-host.mjs", import.meta.url));

function run(root: string, action?: "--verify-source" | "--verify-build", failure?: RegExp) {
  const result = spawnSync(process.execPath, [script, root, ...(action ? [action] : [])], {encoding: "utf8"});
  if (failure) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, failure);
    return;
  }
  assert.equal(result.status, 0, "a ferramenta deve aceitar o inventário esperado");
  return JSON.parse(result.stdout);
}

function put(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, text);
}

test("pacote Hydro Live reproduzível, independente do TEST e sem carregadores locais", t => {
  const workspace = mkdtempSync(join(tmpdir(), "floodsim-host-"));
  t.after(() => rmSync(workspace, {recursive: true, force: true}));
  const first = join(workspace, "first"), second = join(workspace, "second");
  const report = run(first);
  assert.equal(report.publicEvents, 13);
  assert.equal(report.sgbLevels, 11);
  assert.deepEqual(run(second), report);
  assert.deepEqual(run(first, "--verify-source"), report);
  const records: {path: string}[] = JSON.parse(readFileSync(join(first, "hydro-host-inputs.json"), "utf8")).files;
  const names = records.map(record => record.path);
  assert.ok(names.includes("lib/history/publicHistorySnapshot.ts"));
  assert.ok(names.includes("components/map/FloodMap.tsx"));
  assert.ok(names.includes("app/api/hydro/series/route.ts"));
  assert.deepEqual(names.filter(name => name.startsWith("tests/")), ["tests/fixtures/hydro/ana-58790002-synthetic.json"]);
  assert.doesNotMatch(names.join("\n"), /privateInea|localArchive|localHistoricalLoader|projectPublicHistory|academic-test|^data\//im);
  const route = readFileSync(join(first, "app/api/history/local-series/route.ts"), "utf8");
  assert.match(route, /return unavailable\(503\)/);
  assert.doesNotMatch(route, /request\.|searchParams|process\.env/);
  const policy = readFileSync(join(first, "lib/hydro/httpPolicy.ts"), "utf8");
  assert.match(policy, /!isProtectedPilot\(env\)/);
  assert.match(policy, /!permitsHydro\(ANA_LIVE, "research"\)/);
  assert.doesNotMatch(policy, /node:fs|anaSnapshotLocation|readLocalArchiveStatus/);
  run(first, undefined, /EEXIST/);
  put(first, "data/research.json", "{}");
  run(first, "--verify-source", /arquivo inesperado/);
  put(second, "hydro-host-inputs.json", "{}");
  run(second, "--verify-source", /digest divergente/);
});

test("verificação do build rejeita escapes de trace, mapas privados e artefatos públicos extras", t => {
  const workspace = mkdtempSync(join(tmpdir(), "floodsim-host-"));
  t.after(() => rmSync(workspace, {recursive: true, force: true}));
  const root = join(workspace, "candidate");
  run(root);
  // Synthetic tree only. A real next build is a separate acceptance gate.
  const manifest = JSON.parse(readFileSync(join(root, "hydro-host-inputs.json"), "utf8"));
  const routes = manifest.files.filter(({path}: {path: string}) => path.startsWith("app/api/"))
    .map(({path}: {path: string}) => path.slice(3, -3));
  for (const name of ["maplibre-gl-worker.mjs", "maplibre-gl-shared.mjs", "LICENSE.txt"]) {
    put(root, "public/maplibre/" + name, "synthetic");
    put(root, "node_modules/maplibre-gl/" + (name.endsWith(".mjs") ? "dist/" : "") + name, "synthetic");
  }
  put(root, ".next/server/app-paths-manifest.json", JSON.stringify(Object.fromEntries(
    ["/page", ...routes].map(path => [path, path + ".js"]))));
  put(root, ".next/server/app/index.rsc", JSON.stringify(manifest.publicEvents));
  put(root, ".next/static/app.js", "export {};");
  const trace = (index: number, file: string) =>
    put(root, ".next/server/" + index + ".nft.json", JSON.stringify({version: 1, files: [file]}));
  for (let i = 0; i < routes.length; i++) trace(i, "../../package.json");
  assert.equal(run(root, "--verify-build").references, routes.length);
  const allowedPaths = ["/page", ...routes];
  const routeManifest = (names: string[]) => put(root, ".next/server/app-paths-manifest.json",
    JSON.stringify(Object.fromEntries(names.map(path => [path, path + ".js"]))));
  routeManifest([...allowedPaths, "/extra/page"]);
  run(root, "--verify-build", /rotas ausentes ou inesperadas/);
  routeManifest(allowedPaths);
  const pg = join(root, "node_modules/pg");
  const alias = "pg-0123456789abcdef";
  const link = join(root, ".next/node_modules", alias);
  mkdirSync(dirname(link), {recursive: true});
  put(root, "node_modules/pg/package.json", '{"name":"pg"}');
  const external = join(workspace, "external");
  mkdirSync(external);
  symlinkSync(external, link, "junction");
  run(root, "--verify-build", /alias pg fora do pacote/);
  rmSync(link);
  symlinkSync(pg, link, "junction");
  trace(0, "../node_modules/" + alias);
  assert.equal(run(root, "--verify-build").pgAliases, 1);
  trace(0, "../node_modules/" + alias + "/package.json");
  run(root, "--verify-build", /trace fora do pacote/);
  put(root, "node_modules/pg/extra.js", "ARCHIVE_SENTINEL_TEST");
  run(root, "--verify-build", /conteúdo privado/);
  put(root, "node_modules/pg/extra.js", "export {};");
  put(workspace, "outside.json", "{}");
  trace(0, "../../../outside.json");
  run(root, "--verify-build", /trace fora do pacote/);
  trace(0, "../../package.json");
  const map = JSON.stringify({version: 3, sources: ["source.ts"], sourcesContent: ["ARCHIVE_SENTINEL_TEST"]});
  put(root, ".next/server/module.js", "//# sourceMappingURL=data:application/json;base64," + Buffer.from(map).toString("base64"));
  run(root, "--verify-build", /conteúdo privado/);
  put(root, ".next/server/module.js", "export {};");
  put(root, ".next/server/module.js.map", map);
  run(root, "--verify-build", /conteúdo privado/);
  put(root, ".next/server/module.js.map", '{"version":3,"sources":[]}');
  assert.equal(run(root, "--verify-build").sourceMaps, 1);
  put(root, ".next/static/app.js.map", '{"version":3,"sources":[]}');
  run(root, "--verify-build", /source map público/);
  put(root, "public/extra.json", "{}");
  run(root, "--verify-build", /somente o MapLibre/);
});
