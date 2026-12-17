/**
 * @fileoverview Monochrome Dark & Light SVG benchmark chart renderer for `upkg`.
 * Generates publication-ready charts aligned with the wrapup v0.2.4 design system
 * from `benchmarks/results.json` across multiple scenarios and peer package managers.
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
 * Format a millisecond duration cleanly with adaptive decimal precision.
 *
 * @param {number} ms - Duration in milliseconds.
 * @returns {string} Human-readable duration string (for example `"13.1 ms"` or `"1,420 ms"`).
 */
function fmtMs(ms) {
  if (!Number.isFinite(ms)) return "n/a";
  if (ms < 10) return `${ms.toFixed(2)} ms`;
  if (ms < 100) return `${ms.toFixed(1)} ms`;
  return `${Math.round(ms).toLocaleString("en-US")} ms`;
}

/**
 * Render a multi-panel horizontal bar chart SVG in either dark or light monochrome theme.
 *
 * @param {{
 *   title: string,
 *   subtitle: string,
 *   panels: Array<{title: string, rows: Array<{label: string, value: number, highlight?: boolean}>}>,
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
  const colW = cols === 3 ? 330 : 462;
  const padX = 24;
  const gapX = 20;
  const width = padX * 2 + cols * colW + (cols - 1) * gapX;
  const labelW = cols === 3 ? 112 : 148;
  const valW = 72;
  const maxBarW = colW - labelW - valW - 12;
  const rowH = 26;

  const maxRows = Math.max(...panels.map((p) => p.rows.length), 1);
  const panelH = 34 + maxRows * rowH + 14;
  const height = 82 + panelH + 24;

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
      parts.push(`    <text x="${(labelW + bw + 7).toFixed(1)}" y="${(y + 11).toFixed(1)}" class="${clsVal}">${escXml(fmtMs(row.value))}</text>`);
    });

    parts.push("  </g>");
  });

  parts.push("</svg>\n");
  return parts.join("\n");
}

/**
 * Extract sorted chart rows from a scenario metrics map.
 *
 * @param {Record<string, {medianMs?: number}>} metricMap - Candidate-to-timing map.
 * @returns {Array<{label: string, value: number, highlight: boolean}>} Chart rows.
 */
function rowsFromMetric(metricMap) {
  const rows = [];
  for (const [candidate, entry] of Object.entries(metricMap || {})) {
    if (!entry || !Number.isFinite(entry.medianMs)) continue;
    rows.push({
      label: candidate,
      value: entry.medianMs,
      highlight: candidate.startsWith("upkg") || candidate.startsWith("up pkg"),
    });
  }
  return rows;
}

/**
 * Render all benchmark SVG charts (dark and light) from a `results.json` document.
 *
 * @param {string} [resultsPath] - Path to `benchmarks/results.json`.
 * @param {string} [assetsDir] - Destination directory for generated SVGs.
 * @returns {string[]} Paths of generated SVG files.
 */
export function renderAllCharts(
  resultsPath = path.join(rootDir, "benchmarks/results.json"),
  assetsDir = path.join(rootDir, "docs/assets")
) {
  const data = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
  const envDesc = data.environment?.machine || "Standardized local runner";
  fs.mkdirSync(assetsDir, { recursive: true });
  const written = [];

  const installPanels = [
    { title: "Cold Install (17-pkg, lower is better)", rows: rowsFromMetric(data.scenarios?.diamond17_cold) },
    { title: "Warm Lockfile Install (17-pkg)", rows: rowsFromMetric(data.scenarios?.diamond17_warm) },
    { title: "Frozen / Offline CI Check", rows: rowsFromMetric(data.scenarios?.diamond17_frozen) },
  ].filter((p) => p.rows.length > 0);

  const scenarioPanels = [
    { title: "Large Graph Warm Install (50-pkg, 96 edges)", rows: rowsFromMetric(data.scenarios?.large50_warm) },
    { title: "Selective Single-Pkg Update", rows: rowsFromMetric(data.scenarios?.selective_update) },
    { title: "Workspace Monorepo Sync (6 members)", rows: rowsFromMetric(data.scenarios?.workspace6_sync) },
  ].filter((p) => p.rows.length > 0);

  for (const theme of ["dark", "light"]) {
    if (installPanels.length > 0) {
      const fp = path.join(assetsDir, `bench_install_${theme}.svg`);
      fs.writeFileSync(
        fp,
        renderBarChartSvg({
          title: "upkg vs Peer Package Managers: 17-Package Multi-Version Diamond",
          subtitle: `${envDesc} | Local package sources, median of ${data.iterations || 5} runs`,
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
          title: "upkg Multi-Scenario Benchmarks: Large Graph, Selective Update & Workspace",
          subtitle: `${envDesc} | Median wall time (ms), lower is better`,
          panels: scenarioPanels,
          theme,
        }),
        "utf8"
      );
      written.push(fp);
    }
  }
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const files = renderAllCharts();
  console.log(`[bench] rendered ${files.length} SVG chart(s): ${files.map((f) => path.relative(rootDir, f)).join(", ")}`);
}
