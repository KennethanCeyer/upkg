/**
 * @fileoverview Monochrome Dark & Light SVG benchmark chart renderer and website data generator for `upkg`.
 * Generates publication-ready charts aligned with the wrapup v0.2.4 design system
 * from `benchmarks/results.json` across 60-package and 150-package multi-tier graphs,
 * selective updates, disk deduplication, and Peak RSS memory usage, and emits `src/data/benchmarks.upx`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

/**
 * Escape XML special characters for safe SVG text interpolation.
 *
 * @param {string} s - Raw text label.
 * @returns {string} XML-escaped string.
 */
function escXml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Format a numeric value with its unit using clean adaptive decimal precision.
 *
 * @param {number} val - Numeric measurement.
 * @param {string} [unit="ms"] - Display unit (for example `"ms"` or `"MiB"`).
 * @returns {string} Human-readable measurement string.
 */
function fmtVal(val, unit = "ms") {
  if (!Number.isFinite(val)) return "n/a";
  if (unit === "MiB") {
    return `${val < 10 ? val.toFixed(1) : Math.round(val)} MiB`;
  }
  if (val < 10) return `${val.toFixed(2)} ms`;
  if (val < 100) return `${val.toFixed(1)} ms`;
  return `${Math.round(val).toLocaleString("en-US")} ms`;
}

/**
 * Render a multi-panel horizontal bar chart SVG in either dark or light monochrome theme.
 *
 * @param {{
 *   title: string,
 *   subtitle: string,
 *   panels: Array<{title: string, unit?: string, rows: Array<{label: string, value: number, highlight?: boolean}>}>,
 *   theme: "dark" | "light"
 * }} cfg - Chart layout and data specification.
 * @returns {string} Complete SVG document string.
 */
export function renderBarChartSvg({ title, subtitle, panels, theme }) {
  const isDark = theme === "dark";
  const bg = isDark ? "#000000" : "#ffffff";
  const border = isDark ? "#1f1f23" : "#e4e4e7";
  const fg = isDark ? "#ffffff" : "#09090b";
  const muted = isDark ? "#a1a1aa" : "#52525b";
  const grid = isDark ? "#262626" : "#e4e4e7";
  const barHi = isDark ? "#ffffff" : "#09090b";
  const barBg = isDark ? "#1c1c1e" : "#f4f4f5";
  const barStroke = isDark ? "#71717a" : "#a1a1aa";

  const cols = panels.length === 3 ? 3 : 2;
  const colW = cols === 3 ? 336 : 470;
  const padX = 24;
  const gapX = 20;
  const width = padX * 2 + cols * colW + (cols - 1) * gapX;
  const labelW = cols === 3 ? 116 : 150;
  const valW = 74;
  const maxBarW = colW - labelW - valW - 12;
  const rowH = 26;

  const maxRows = Math.max(...panels.map((p) => p.rows.length), 1);
  const panelH = 34 + maxRows * rowH + 14;
  const height = 84 + panelH + 22;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escXml(title)}">`,
    "  <style>",
    `    .title { font: 700 17px 'Gilroy', 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; fill: ${fg}; }`,
    `    .sub { font: 400 12px 'Gilroy', 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; fill: ${muted}; }`,
    `    .panel { font: 700 12.5px 'Gilroy', 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; fill: ${fg}; }`,
    `    .lbl { font: 500 11px 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: ${muted}; }`,
    `    .lbl-hi { font: 700 11px 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: ${fg}; }`,
    `    .val { font: 500 10.5px 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: ${muted}; font-variant-numeric: tabular-nums; }`,
    `    .val-hi { font: 700 10.5px 'Roboto Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; fill: ${fg}; font-variant-numeric: tabular-nums; }`,
    "  </style>",
    `  <rect width="${width}" height="${height}" rx="12" fill="${bg}" stroke="${border}" stroke-width="1"/>`,
    `  <text x="${padX}" y="32" class="title">${escXml(title)}</text>`,
    `  <text x="${padX}" y="52" class="sub">${escXml(subtitle)}</text>`,
  ];

  panels.forEach((panel, pIdx) => {
    const gx = padX + pIdx * (colW + gapX);
    const gy = 76;
    const unit = panel.unit || "ms";
    const rows = [...panel.rows].sort((a, b) => a.value - b.value);
    const maxVal = Math.max(...rows.map((r) => r.value), 1);
    const axisTop = 24;
    const axisBottom = 24 + rows.length * rowH;

    parts.push(`  <g transform="translate(${gx},${gy})">`);
    parts.push(`    <text x="0" y="14" class="panel">${escXml(panel.title)}</text>`);

    for (let g = 1; g <= 4; g++) {
      const lx = (labelW + (maxBarW * g) / 4).toFixed(1);
      parts.push(`    <line x1="${lx}" y1="${axisTop}" x2="${lx}" y2="${axisBottom}" stroke="${grid}" stroke-width="1"/>`);
    }
    parts.push(`    <line x1="${labelW}" y1="${axisTop}" x2="${labelW}" y2="${axisBottom}" stroke="${fg}" stroke-width="1.25"/>`);

    rows.forEach((row, rIdx) => {
      const y = axisTop + rIdx * rowH + 6;
      const bw = Math.max(4, (row.value / maxVal) * maxBarW);
      const clsLbl = row.highlight ? "lbl-hi" : "lbl";
      const clsVal = row.highlight ? "val-hi" : "val";
      const fill = row.highlight ? barHi : barBg;
      const stroke = row.highlight ? barHi : barStroke;
      parts.push(`    <text x="${labelW - 8}" y="${(y + 11).toFixed(1)}" text-anchor="end" class="${clsLbl}">${escXml(row.label)}</text>`);
      parts.push(`    <rect x="${labelW}" y="${y}" width="${bw.toFixed(1)}" height="14" rx="4" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`);
      parts.push(`    <text x="${(labelW + bw + 7).toFixed(1)}" y="${(y + 11).toFixed(1)}" class="${clsVal}">${escXml(fmtVal(row.value, unit))}</text>`);
    });

    parts.push("  </g>");
  });

  parts.push("</svg>\n");
  return parts.join("\n");
}

/**
 * Extract sorted chart rows from a scenario metrics map.
 *
 * @param {Record<string, {medianMs?: number, peakRssMb?: number | null}>} metricMap - Candidate-to-timing map.
 * @returns {Array<{label: string, value: number, peakRssMb: number | null, highlight: boolean}>} Chart rows.
 */
function rowsFromMetric(metricMap) {
  const rows = [];
  for (const [candidate, entry] of Object.entries(metricMap || {})) {
    if (!entry || !Number.isFinite(entry.medianMs)) continue;
    rows.push({
      label: candidate,
      value: entry.medianMs,
      peakRssMb: Number.isFinite(entry.peakRssMb) ? entry.peakRssMb : null,
      highlight: candidate.startsWith("upkg") || candidate.startsWith("up pkg"),
    });
  }
  return rows;
}

/**
 * Extract Peak RSS rows (in MiB) from the `peakRss` summary map.
 *
 * @param {object} data - Full `results.json` benchmark payload.
 * @returns {Array<{label: string, value: number, highlight: boolean}>} Peak RSS chart rows.
 */
function rowsFromPeakRss(data) {
  const rows = [];
  const src = data.peakRss || {};
  for (const [candidate, entry] of Object.entries(src)) {
    const val = entry?.coldRssMb ?? entry?.warmRssMb ?? entry?.maxRssMb;
    if (!Number.isFinite(val)) continue;
    rows.push({
      label: candidate,
      value: val,
      highlight: candidate.startsWith("upkg") || candidate.startsWith("up pkg"),
    });
  }
  return rows;
}

/**
 * Emit `src/data/benchmarks.upx` from `benchmarks/results.json` so the website
 * `BenchmarksPage` stays 100% synchronized with verified benchmark artifacts.
 *
 * @param {object} data - Parsed `benchmarks/results.json` payload.
 * @param {string} [outPath] - Destination `.upx` module path.
 * @returns {string} Path written.
 */
export function writeBenchmarksDataModule(
  data,
  outPath = path.join(rootDir, "src/data/benchmarks.upx")
) {
  const n2 = data.environment?.n2 || {};
  const benchEnv = {
    machineType: n2.machineType
      ? `GCP ${n2.machineType} (${n2.cpuPlatform || "Intel Ice Lake"})`
      : data.environment?.machine || "Isolated Linux Runner",
    cpu: n2.cpu || data.environment?.machine || "x86_64",
    vcpus: n2.vcpus || data.environment?.vcpus || 8,
    memoryGb: n2.memoryGb || 32,
    os: n2.os || data.environment?.platform || "linux/x64",
    zone: n2.zone || "us-central1-a",
    upVersion: n2.upVersion || data.tools?.["upkg (-O3)"] || "up 0.2.0",
    runUrl: n2.runUrl || data.environment?.runUrl || "https://github.com/KennethanCeyer/up/actions/workflows/bench-n2-gcp.yml",
    timestampUtc: n2.timestampUtc || data.generatedAt || "",
    warmupRuns: data.warmupRuns || 1,
    measuredRuns: data.iterations || 5,
    coldRuns: data.coldIterations || 5,
    methodology: data.methodology || "",
  };

  const suiteSpecs = [
    {
      id: "diamond60_warm",
      label: "60-Pkg Warm",
      title: "Warm Cache Install (60 packages, 4 tiers, 170 edges)",
      unit: "ms",
      note: "Global cache and lockfile populated; project-local node_modules or .venv cleared before each run.",
      rows: rowsFromMetric(data.scenarios?.diamond60_warm),
    },
    {
      id: "diamond60_frozen",
      label: "60-Pkg Frozen",
      title: "Frozen / Offline Lockfile Verify (60 packages)",
      unit: "ms",
      note: "Zero-network lockfile and integrity verification across all 60 packages.",
      rows: rowsFromMetric(data.scenarios?.diamond60_frozen),
    },
    {
      id: "diamond60_cold",
      label: "60-Pkg Cold",
      title: "Cold Install (60 packages, empty cache, no lockfile)",
      unit: "ms",
      note: "Full transitive SemVer resolution, multi-version isolation, download or clone, and lockfile generation.",
      rows: rowsFromMetric(data.scenarios?.diamond60_cold),
    },
    {
      id: "diamond60_update",
      label: "60-Pkg Update",
      title: "Selective Update / Re-Resolution (bench-core 1.2.0 to 1.2.5)",
      unit: "ms",
      note: "Upgrades bench-core across the 60-package diamond while preserving unrelated version pins.",
      rows: rowsFromMetric(data.scenarios?.diamond60_update),
    },
    {
      id: "nested150_warm",
      label: "150-Pkg Warm",
      title: "150-Package Nested Graph Warm Install (5 tiers, 395 edges)",
      unit: "ms",
      note: "Scale-up 150-package 5-tier deep diamond with warm global store and lockfile.",
      rows: rowsFromMetric(data.scenarios?.nested150_warm),
    },
    {
      id: "nested150_frozen",
      label: "150-Pkg Frozen",
      title: "150-Package Nested Graph Frozen Verify (395 edges)",
      unit: "ms",
      note: "Offline lockfile verification across all 150 packages and 395 dependency edges.",
      rows: rowsFromMetric(data.scenarios?.nested150_frozen),
    },
    {
      id: "nested150_cold",
      label: "150-Pkg Cold",
      title: "150-Package Nested Graph Cold Install (395 edges)",
      unit: "ms",
      note: "Cold full resolution and installation of all 150 packages from empty caches.",
      rows: rowsFromMetric(data.scenarios?.nested150_cold),
    },
    {
      id: "peak_rss",
      label: "Peak RSS",
      title: "Peak RSS Memory Footprint (60-package cold install)",
      unit: "MiB",
      note: "Measured directly via /usr/bin/time child ru_maxrss (lower is better).",
      rows: rowsFromPeakRss(data).map((r) => ({ ...r, peakRssMb: r.value })),
    },
  ]
    .filter((s) => s.rows.length > 0)
    .map((s) => ({
      id: s.id,
      label: s.label,
      title: s.title,
      unit: s.unit,
      lowerIsBetter: true,
      note: s.note,
      rows: s.rows.map((r) => ({
        lang: r.label,
        value: r.value,
        rssMb: r.peakRssMb ?? null,
        highlight: Boolean(r.highlight),
      })),
    }));

  const diskRows = Object.entries(data.diskDedup || {}).map(([tool, info]) => ({
    tool,
    copies: info.copies ?? data.diskCopies?.[tool] ?? 0,
    uniqueDiskKb: info.uniqueDiskKb ?? 0,
    logicalDiskKb: info.logicalDiskKb ?? 0,
    version: data.tools?.[tool] || "",
  }));

  const rssRows = Object.entries(data.peakRss || {}).map(([tool, info]) => ({
    tool,
    coldRssMb: info.coldRssMb ?? null,
    warmRssMb: info.warmRssMb ?? null,
    frozenRssMb: info.frozenRssMb ?? null,
    maxRssMb: info.maxRssMb ?? null,
    version: data.tools?.[tool] || "",
  }));

  const content = [
    "// Auto-generated from benchmarks/results.json by benchmarks/render_charts.mjs",
    `export const BENCH_ENV = ${JSON.stringify(benchEnv, null, 4)}`,
    "",
    `export const BENCH_TOOLS = ${JSON.stringify(data.tools || {}, null, 4)}`,
    "",
    `export const BENCH_SUITES = ${JSON.stringify(suiteSpecs, null, 4)}`,
    "",
    `export const BENCH_DISK_DEDUP = ${JSON.stringify(diskRows, null, 4)}`,
    "",
    `export const BENCH_PEAK_RSS = ${JSON.stringify(rssRows, null, 4)}`,
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, content, "utf8");
  return outPath;
}

/**
 * Render all benchmark SVG charts (dark and light) and update `src/data/benchmarks.upx`
 * from a `results.json` document.
 *
 * @param {string} [resultsPath] - Path to `benchmarks/results.json`.
 * @param {string} [assetsDir] - Destination directory for generated SVGs.
 * @returns {string[]} Paths of generated SVG and data files.
 */
export function renderAllCharts(
  resultsPath = path.join(rootDir, "benchmarks/results.json"),
  assetsDir = path.join(rootDir, "docs/assets")
) {
  const data = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
  const envDesc = data.environment?.machine || "Standardized isolated runner";
  const runs = data.iterations || 5;
  fs.mkdirSync(assetsDir, { recursive: true });
  const written = [];

  const installPanels = [
    { title: "Cold Install (60 pkgs, 170 edges)", unit: "ms", rows: rowsFromMetric(data.scenarios?.diamond60_cold) },
    { title: "Warm Cache Install (60 pkgs)", unit: "ms", rows: rowsFromMetric(data.scenarios?.diamond60_warm) },
    { title: "Frozen Lockfile Verify (60 pkgs)", unit: "ms", rows: rowsFromMetric(data.scenarios?.diamond60_frozen) },
  ].filter((p) => p.rows.length > 0);

  const scenarioPanels = [
    { title: "150-Pkg Nested Warm (395 edges)", unit: "ms", rows: rowsFromMetric(data.scenarios?.nested150_warm) },
    { title: "Selective Update (1.2.0 to 1.2.5)", unit: "ms", rows: rowsFromMetric(data.scenarios?.diamond60_update) },
    { title: "Peak RSS Memory (60-pkg cold)", unit: "MiB", rows: rowsFromPeakRss(data) },
  ].filter((p) => p.rows.length > 0);

  for (const theme of ["dark", "light"]) {
    if (installPanels.length > 0) {
      const fp = path.join(assetsDir, `bench_install_${theme}.svg`);
      fs.writeFileSync(
        fp,
        renderBarChartSvg({
          title: "upkg (-O3) vs Peer Package Managers: 60-Package Multi-Tier Diamond",
          subtitle: `${envDesc} | Local registries, warmup + median of ${runs} runs (lower is better)`,
          panels: installPanels,
          theme,
        }),
        "utf8"
      );
      written.push(fp);
    }

    if (scenarioPanels.length > 0) {
      const fp = path.join(assetsDir, `bench_scenarios_${theme}.svg`);
      fs.writeFileSync(
        fp,
        renderBarChartSvg({
          title: "upkg (-O3) Scale, Resolution Update, and Peak RSS Comparison",
          subtitle: `${envDesc} | 150-pkg 5-tier graph, selective update, and /usr/bin/time Peak RSS`,
          panels: scenarioPanels,
          theme,
        }),
        "utf8"
      );
      written.push(fp);
    }
  }

  const dataModPath = writeBenchmarksDataModule(data);
  written.push(dataModPath);
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const files = renderAllCharts();
  console.log(`[bench] rendered ${files.length} artifact(s): ${files.map((f) => path.relative(rootDir, f)).join(", ")}`);
}
