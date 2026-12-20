import { A4, fit, hexColor, PdfDoc, textWidth, wrap, type Page, type Rgb } from "../pdf/writer.js";
import type { Metric, MonthlyReport, Section, Table } from "./collect.js";
import type { Branding } from "./store.js";

/** Lays out a monthly report as an A4 PDF in the agency's colours, with its logo. */

const M = 40; // page margin
const W = A4.w - M * 2;
const BOTTOM = A4.h - 50;
const INK: Rgb = [0.08, 0.13, 0.24];
const SOFT: Rgb = [0.35, 0.39, 0.47];
const LINE: Rgb = [0.88, 0.87, 0.84];
const TILE: Rgb = [0.965, 0.955, 0.94];
const GOOD: Rgb = [0.11, 0.45, 0.27];
const BAD: Rgb = [0.7, 0.15, 0.12];

const fmt = (m: Metric, v: number) => (m.kind === "percent" ? `${v.toFixed(1)}%` : m.kind === "position" ? v.toFixed(1) : Math.round(v).toLocaleString("en-US"));

/** "+12% vs October", "0.3 points lower", "better by 1.2": empty when there's nothing to compare. Second value: true good, false bad, null neutral. */
export function changeText(m: Metric, previousName: string): [string, boolean | null] {
  if (m.now === null || m.before === null) return ["", null];
  const d = m.now - m.before;
  if (m.kind === "position") {
    if (Math.abs(d) < 0.05) return [`same as ${previousName}`, null];
    return [`${d < 0 ? "better" : "worse"} by ${Math.abs(d).toFixed(1)} vs ${previousName}`, d < 0];
  }
  if (m.kind === "percent") {
    if (Math.abs(d) < 0.05) return [`same as ${previousName}`, null];
    return [`${d > 0 ? "+" : "-"}${Math.abs(d).toFixed(1)} points vs ${previousName}`, d > 0];
  }
  if (d === 0) return [`same as ${previousName}`, null];
  if (m.before === 0) return [`up from 0 in ${previousName}`, true];
  const pct = (d / m.before) * 100;
  return [`${d > 0 ? "+" : "-"}${Math.abs(pct) >= 10 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(1)}% vs ${previousName}`, d > 0];
}

export interface RenderInput {
  report: MonthlyReport;
  branding: Branding;
  /** Who the report is for: the client's name, or the website. */
  clientName: string;
}

export function renderReport({ report, branding, clientName }: RenderInput): Buffer {
  const primary = hexColor(branding.primary);
  const accent = hexColor(branding.accent);
  const brand = branding.brandName ?? "Monthly report";
  const prevName = new Date(`${report.previous.start}T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
  const doc = new PdfDoc(`${clientName}: ${report.monthName} report`);
  let page: Page;
  let y = 0;

  const footer = (p: Page, n: number) => {
    p.line(M, A4.h - 36, A4.w - M, A4.h - 36, LINE);
    p.text(fit(branding.footer ?? `${brand} · ${clientName} · ${report.monthName}`, 8, W - 60), M, A4.h - 24, { size: 8, color: SOFT });
    p.text(`Page ${n}`, A4.w - M, A4.h - 24, { size: 8, color: SOFT, align: "right" });
  };
  const newPage = (first = false) => {
    page = doc.addPage();
    page.rect(0, 0, A4.w, 6, primary);
    if (first) {
      let logoW = 0;
      if (branding.logo) logoW = page.image(branding.logo, M, 30, 150, 54).w;
      page.text(fit(brand, 12, W - logoW - 20), A4.w - M, 48, { size: 12, font: "bold", color: primary, align: "right" });
      page.text(`${report.range.start} to ${report.range.end}`, A4.w - M, 64, { size: 9, color: SOFT, align: "right" });
      page.text(fit(clientName, 26, W), M, 126, { size: 26, font: "bold", color: INK });
      page.text(`${report.monthName} report${report.site ? ` for ${report.site}` : ""}`, M, 148, { size: 12, color: SOFT });
      page.rect(M, 162, 60, 3, accent);
      y = 190;
    } else {
      page.text(fit(`${clientName} · ${report.monthName}`, 9, W), M, 28, { size: 9, color: SOFT });
      y = 50;
    }
    footer(page, doc.pages.length);
  };
  const need = (h: number) => {
    if (y + h > BOTTOM) newPage();
  };

  const tiles = (metrics: Metric[]) => {
    const per = 3;
    const gap = 10;
    const tw = (W - gap * (per - 1)) / per;
    const th = 58;
    for (let i = 0; i < metrics.length; i += per) {
      need(th + gap);
      metrics.slice(i, i + per).forEach((m, j) => {
        const x = M + j * (tw + gap);
        page.rect(x, y, tw, th, TILE);
        page.rect(x, y, 3, th, accent);
        page.text(fit(m.label, 8.5, tw - 20), x + 12, y + 16, { size: 8.5, color: SOFT });
        page.text(m.now === null ? "–" : fmt(m, m.now), x + 12, y + 37, { size: 18, font: "bold", color: INK });
        const [t, good] = changeText(m, prevName);
        if (t) page.text(fit(t, 8, tw - 20), x + 12, y + 51, { size: 8, color: good === null ? SOFT : good ? GOOD : BAD });
      });
      y += th + gap;
    }
  };

  const bars = (label: string, values: { day: string; value: number }[]) => {
    if (values.length < 2) return;
    const h = 70;
    need(h + 34);
    page.text(label, M, y + 10, { size: 9, font: "bold", color: SOFT });
    y += 18;
    const max = Math.max(1, ...values.map((v) => v.value));
    const bw = W / values.length;
    values.forEach((v, i) => {
      const bh = (v.value / max) * h;
      if (bh > 0) page.rect(M + i * bw + bw * 0.15, y + h - bh, bw * 0.7, bh, accent);
    });
    page.line(M, y + h, M + W, y + h, LINE);
    page.text(values[0].day.slice(5), M, y + h + 11, { size: 7.5, color: SOFT });
    page.text(values[values.length - 1].day.slice(5), M + W, y + h + 11, { size: 7.5, color: SOFT, align: "right" });
    page.text(`highest ${max.toLocaleString("en-US")}`, M + W, y + 8, { size: 7.5, color: SOFT, align: "right" });
    y += h + 22;
  };

  const table = (t: Table) => {
    if (!t.rows.length) return;
    const rowH = 17;
    need(rowH * 3 + 14);
    page.text(t.title, M, y + 10, { size: 9, font: "bold", color: SOFT });
    y += 16;
    // The first column takes what the number columns leave.
    const numW = 70;
    const firstW = W - numW * (t.columns.length - 1);
    const colX = (i: number) => (i === 0 ? M + 6 : M + firstW + numW * i - 6);
    const head = () => {
      page.rect(M, y, W, rowH, TILE);
      t.columns.forEach((c, i) => page.text(c, colX(i), y + 12, { size: 8, font: "bold", color: SOFT, align: i === 0 ? "left" : "right" }));
      y += rowH;
    };
    head();
    for (const r of t.rows) {
      if (y + rowH > BOTTOM) {
        newPage();
        head();
      }
      r.forEach((cell, i) => page.text(fit(cell, 8.5, (i === 0 ? firstW : numW) - 14), colX(i), y + 12, { size: 8.5, color: INK, align: i === 0 ? "left" : "right" }));
      page.line(M, y + rowH, M + W, y + rowH, LINE, 0.4);
      y += rowH;
    }
    y += 12;
  };

  const section = (s: Section) => {
    need(60);
    page.text(s.title, M, y + 14, { size: 15, font: "bold", color: primary });
    if (s.subtitle) page.text(fit(s.subtitle, 9, W - textWidth(s.title, 15, "bold") - 16), A4.w - M, y + 14, { size: 9, color: SOFT, align: "right" });
    page.line(M, y + 22, A4.w - M, y + 22, LINE);
    y += 34;
    if (s.problem) {
      for (const l of wrap(`Not included this month: ${s.problem}`, 9, W)) {
        need(14);
        page.text(l, M, y + 9, { size: 9, color: SOFT });
        y += 13;
      }
      y += 14;
      return;
    }
    tiles(s.metrics);
    if (s.daily) bars(s.daily.label, s.daily.values);
    for (const t of s.tables ?? []) table(t);
    y += 10;
  };

  newPage(true);
  if (!report.sections.length) page!.text("Connect a service in Settings to fill this report.", M, y + 10, { size: 10, color: SOFT });
  for (const s of report.sections) section(s);
  need(30);
  for (const l of wrap(
    "Numbers come from Google Search Console, Google Analytics, Instagram, Google Business Profile and this account's own rank tracker and link-in-bio page, for the month shown (UTC). Search Console is about 3 days behind. Instagram reach for the month adds two half-month figures, so a person reached in both halves counts twice.",
    7.5,
    W,
  )) {
    need(11);
    page!.text(l, M, y + 8, { size: 7.5, color: SOFT });
    y += 10;
  }
  return doc.toBuffer();
}
