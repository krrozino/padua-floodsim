import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const [directory, action] = process.argv.slice(2);
if (!directory || (action !== undefined && action !== "--rebase-traces")) {
  throw new Error("Informe o diretório do pacote e, na preparação, --rebase-traces.");
}
const root = resolve(directory);
const dependencies = realpathSync(join(root, "node_modules"));
const next = join(root, ".next");
const seed = "tests/fixtures/hydro/ana-58790002-synthetic.json";
const forbidden = /ARCHIVE_SENTINEL|HIST-\d{4}-\d{2}-\d{2}|historicalCatalog|candidate_events|projectPublicHistory|hydroMonitoringService|anaSnapshot|data\/metadata\/hydrology|drive\.google\.com|rigeo\.sgb\.gov\.br|alertadecheias\.inea\.rj\.gov\.br|\b42[8] cm|\b431 cm|periodAggregateNote|sourceArchiveSha256/i;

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
assert.equal(JSON.parse(inputs).filter(({ path }) => path.endsWith(".json") && path.startsWith("tests/")).length, 1);
const server = files(join(next, "server"));
const browser = files(join(next, "static"));
const traces = [...server, ...readdirSync(next).map(file => join(next, file))]
  .filter(path => path.endsWith(".nft.json"));
assert.ok(server.some(path => path.endsWith(".rsc")) && browser.some(path => path.endsWith(".js")));
assert.ok(traces.length >= 3);
let references = 0;
for (const trace of traces) {
  const data = JSON.parse(readFileSync(trace, "utf8"));
  data.files = data.files.map(file => {
    const target = resolve(dirname(trace), file);
    const localDependencies = join(root, "node_modules");
    references++;
    if (isWithin(localDependencies, target)) {
      assert.ok(existsSync(target), file);
      return file;
    }
    if (action === "--rebase-traces" && isWithin(dependencies, target)) {
      assert.ok(existsSync(target), file);
      return relative(dirname(trace), join(localDependencies, relative(dependencies, target))).split(sep).join("/");
    }
    assert.ok(isWithin(next, target) || target === join(root, "package.json") || target === join(root, seed), file);
    assert.ok(existsSync(target), file);
    return file;
  });
  if (action) writeFileSync(trace, JSON.stringify(data) + "\n");
}
for (const path of new Set([...server, ...browser, ...traces])) {
  assert.doesNotMatch(readFileSync(path, "utf8"), forbidden, path);
}
console.log(JSON.stringify({ inputs: JSON.parse(inputs).length, server: server.length,
  browser: browser.length, traces: traces.length, references,
  sourceMaps: [...server, ...browser].filter(path => path.endsWith(".map")).length }));
