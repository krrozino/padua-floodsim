import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
if (!process.argv[2]) throw new Error("Informe um diretório de saída novo em D:.");
const output = resolve(process.argv[2]);
const fromRoot = relative(root, output);
if (!fromRoot || (!fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot))) {
  throw new Error("A saída deve ficar fora da worktree.");
}

// Only these inputs are physically available to the academic compilation.
const shared = [
  "package.json", "package-lock.json", "tsconfig.json", "postcss.config.mjs", "vercel.json",
  "NOTICE.md", "CITATION.cff",
  "app/globals.css",
  "components/history/EventComparisonPanel.tsx",
  "components/history/EventDetailPanel.tsx",
  "components/history/FloodHistorySection.tsx",
  "components/history/HistoricalHydrographViewer.tsx",
  "components/monitoring/AnaRiverCard.tsx",
  "components/monitoring/RioAgoraChart.tsx",
  "lib/history/exportFormats.ts",
  "lib/history/hydrographCore.ts",
  "lib/history/hydrographTypes.ts",
  "lib/history/normalize.ts",
  "lib/history/publicHistory.ts",
  "lib/history/publicHistoryDownload.ts",
  "lib/hydro/anaContract.ts",
  "lib/hydro/anaSeries.ts",
  "lib/hydro/anaSynthetic.ts",
  "lib/hydro/temporalContract.ts",
  "lib/hydro/windowMetrics.ts",
  "lib/hydro/anaArchive.ts",
  "lib/hydro/seriesContract.ts",
  "lib/hydro/liveMetrics.ts",
  "lib/hydro/monitoringState.ts",
  "lib/hydro/useHydroMonitoring.ts",
  "components/monitoring/RioAgora.module.css",
  "lib/history/historicalSeries.ts",
  "components/history/HistoricalSeriesPanel.tsx",
  "tests/fixtures/hydro/ana-58790002-synthetic.json",
];
const entries = [
  "app/layout.tsx", "app/page.tsx", "app/api/hydro/observations/route.ts", "next.config.mjs",
];
const files = [...shared.map(path => [path, path]), ...entries.map(path => ["academic-test/" + path, path])];
mkdirSync(output);
const manifest = files.map(([source, path]) => {
  const input = readFileSync(join(root, source));
  const bytes = source === "package.json" ? academicPackage(input) : input;
  const target = join(output, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes, { flag: "wx" });
  return {
    source, path, sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(source === "package.json" ? { generated: "academic-package-scripts" } : {}),
  };
});
const manifestPath = "academic-inputs.json";
writeFileSync(join(output, manifestPath), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
const timestamp = new Date("2000-01-01T00:00:00Z");
for (const path of [...manifest.map(({ path }) => path), manifestPath]) {
  utimesSync(join(output, path), timestamp, timestamp);
}

function academicPackage(input) {
  const pkg = JSON.parse(input);
  pkg.scripts = { build: "next build --webpack", start: "next start" };
  return Buffer.from(JSON.stringify(pkg, null, 2) + "\n");
}
