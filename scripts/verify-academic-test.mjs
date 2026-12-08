import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const [directory, action] = process.argv.slice(2);
if (!directory || (action !== undefined && action !== "--source")) {
  throw new Error("Informe o diretório extraído e use --source antes de instalar ou compilar.");
}
const root = resolve(directory);
const next = join(root, ".next");
const seed = "tests/fixtures/hydro/ana-58790002-synthetic.json";
const forbidden = /ARCHIVE_SENTINEL|HIST-\d{4}-\d{2}-\d{2}|historicalCatalog|candidate_events|projectPublicHistory|hydroMonitoringService|readAnaSnapshot|data\/metadata\/hydrology|drive\.google\.com|rigeo\.sgb\.gov\.br|alertadecheias\.inea\.rj\.gov\.br|\b428 cm|\b431 cm|periodAggregateNote|sourceArchiveSha256/i;

function isWithin(parent, path) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    const path = join(directory, item.name);
    assert.ok(!item.isSymbolicLink(), path);
    return item.isDirectory() ? files(path) : [path];
  });
}

const inputs = readFileSync(join(root, "academic-inputs.json"), "utf8");
assert.doesNotMatch(inputs, forbidden);
const manifest = JSON.parse(inputs);
assert.deepEqual(manifest.filter(({ path }) => path.startsWith("tests/")).map(({ path }) => path), [seed]);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
assert.deepEqual(pkg.scripts, { build: "next build --webpack", start: "next start" });
assert.deepEqual(pkg.dependencies, lock.packages[""].dependencies);
assert.deepEqual(pkg.devDependencies, lock.packages[""].devDependencies);
for (const { path, sha256 } of manifest) {
  const target = resolve(root, path);
  assert.ok(isWithin(root, target) && !lstatSync(target).isSymbolicLink(), path);
  const bytes = readFileSync(target);
  // Next can add settings to its local tsconfig during the build.
  if (action === "--source" || path !== "tsconfig.json") {
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, path);
  }
  assert.doesNotMatch(bytes.toString("utf8"), forbidden, path);
}
if (action === "--source") {
  const actual = files(root).map(path => relative(root, path).split(sep).join("/")).sort((a, b) => a.localeCompare(b));
  const expected = [...manifest.map(({ path }) => path), "academic-inputs.json"].sort((a, b) => a.localeCompare(b));
  assert.deepEqual(actual, expected);
  console.log(JSON.stringify({ sourceInputs: manifest.length }));
  process.exit(0);
}

const localDependencies = join(root, "node_modules");
assert.ok(lstatSync(localDependencies).isDirectory() && !lstatSync(localDependencies).isSymbolicLink());
const server = files(join(next, "server"));
const browser = files(join(next, "static"));
const traces = [...server, ...readdirSync(next).map(file => join(next, file))]
  .filter(path => path.endsWith(".nft.json"));
assert.ok(server.some(path => path.endsWith(".rsc")) && browser.some(path => path.endsWith(".js")));
assert.ok(traces.length >= 3);
let references = 0;
for (const trace of traces) {
  const data = JSON.parse(readFileSync(trace, "utf8"));
  for (const file of data.files) {
    const target = resolve(dirname(trace), file);
    references++;
    assert.ok(isWithin(localDependencies, target) || isWithin(next, target) ||
      target === join(root, "package.json") || target === join(root, seed), file);
    assert.ok(existsSync(target), file);
  }
}
for (const path of new Set([...server, ...browser, ...traces])) {
  assert.doesNotMatch(readFileSync(path, "utf8"), forbidden, path);
}
console.log(JSON.stringify({ inputs: manifest.length, server: server.length,
  browser: browser.length, traces: traces.length, references,
  sourceMaps: [...server, ...browser].filter(path => path.endsWith(".map")).length }));
