#!/usr/bin/env node
// Fallback site capture for environments where `hyperframes capture` cannot reach the
// web (it dials sites directly through its own local proxy, so it fails behind an
// egress proxy, e.g. Claude Code cloud sessions: net::ERR_TUNNEL_CONNECTION_FAILED).
//
//   node capture-playwright.mjs <url> -o <capture dir> [--max-screenshots 12]
//   node brand-intake.mjs <url> --project <dir> --capture <capture dir>
//
// Uses Playwright's Chromium through HTTPS_PROXY when set, and writes the same layout
// brand-intake.mjs reads from a HyperFrames capture:
//   extracted/tokens.json  design-styles.json  fonts-manifest.json  page.html  visible-text.txt
//   assets/ (images, favicon-*, logo-*)  assets/fonts/  assets/svgs/logo-*.svg
//   screenshots/scroll-NN.png
// Needs `playwright` resolvable (global or local); the rest of the skill has no npm deps.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const url = argv.find((a) => /^https?:\/\//.test(a));
const out = opt("-o") || opt("--out");
if (!url || !out) { console.error("usage: capture-playwright.mjs <url> -o <capture dir> [--max-screenshots 12]"); process.exit(1); }
const maxShots = +opt("--max-screenshots", 12);

let chromium;
try { ({ chromium } = createRequire(import.meta.url)("playwright")); }
catch { try { ({ chromium } = await import("playwright")); } catch { console.error("playwright is not installed (npm i -g playwright)"); process.exit(1); } }

fs.rmSync(out, { recursive: true, force: true });
const D = (...p) => { const d = path.join(out, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const [EXT, ASSETS, FONTS, SVGS, SHOTS] = [D("extracted"), D("assets"), D("assets", "fonts"), D("assets", "svgs"), D("screenshots")];
const W = 1440, H = 900;

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch(proxy ? { proxy: { server: proxy } } : {});
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
const page = await ctx.newPage();

// keep every font, stylesheet and image the page loads
const fontsByUrl = new Map(), css = [], images = new Map();
const short = (u) => crypto.createHash("sha1").update(u).digest("hex").slice(0, 10);
page.on("response", async (res) => {
  try {
    const t = res.request().resourceType(), u = res.url();
    if (!res.ok()) return;
    if (t === "font") {
      const ext = (u.match(/\.(woff2?|ttf|otf)(?:$|\?)/i) || [, "woff2"])[1].toLowerCase();
      const base = path.basename(new URL(u).pathname).replace(/\.(woff2?|ttf|otf)$/i, "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60);
      const file = `${base || "font"}-${short(u)}.${ext}`;
      fs.writeFileSync(path.join(FONTS, file), await res.body());
      fontsByUrl.set(u, file);
    } else if (t === "stylesheet") {
      css.push({ url: u, text: await res.text() });
    } else if (t === "image") {
      const ct = res.headers()["content-type"] || "";
      const ext = /png/.test(ct) ? "png" : /jpe?g/.test(ct) ? "jpg" : /webp/.test(ct) ? "webp" : /avif/.test(ct) ? "avif" : /svg/.test(ct) ? "svg" : null;
      if (!ext) return;
      const body = await res.body();
      if (body.length < 2000 && ext !== "svg") return;
      const base = path.basename(new URL(u).searchParams.get("url") || new URL(u).pathname).replace(/\.[a-z0-9]+$/i, "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 50);
      const file = `${base || "img"}-${short(u)}.${ext}`;
      fs.writeFileSync(path.join(ASSETS, file), body);
      images.set(u, file);
    }
  } catch {}
});

await page.goto(url, { waitUntil: "networkidle", timeout: 60000 }).catch(() => page.waitForLoadState("load"));
await page.waitForTimeout(1500);

// scroll the whole page: triggers lazy images, and takes the viewport screenshots
const total = await page.evaluate(() => document.documentElement.scrollHeight);
const stops = Math.min(maxShots, Math.max(1, Math.ceil(total / H)));
for (let i = 0; i < stops; i++) {
  await page.evaluate((y) => window.scrollTo(0, y), i * H);
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(SHOTS, `scroll-${String(i).padStart(2, "0")}.png`) });
}
await page.evaluate(() => window.scrollTo(0, 0));
await page.waitForTimeout(500);

// measure colours, type, buttons, radius, headings and logo candidates in the page
const m = await page.evaluate(() => {
  const hex = (c) => {
    const x = (c || "").match(/rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+))?/);
    if (!x || (x[4] !== undefined && +x[4] < 0.5)) return null;
    return "#" + [x[1], x[2], x[3]].map((v) => Math.round(+v).toString(16).padStart(2, "0")).join("").toUpperCase();
  };
  const vis = (el, r) => { const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && +s.opacity > 0.05; };
  const stats = {}, freq = {};
  const st = (h) => (stats[h] ||= { hex: h, maxArea: 0, textCount: 0, interactiveBg: 0 });
  const bodyBg = hex(getComputedStyle(document.body).backgroundColor) || hex(getComputedStyle(document.documentElement).backgroundColor) || "#FFFFFF";
  st(bodyBg).maxArea = innerWidth * document.documentElement.scrollHeight * 0.5;
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (!vis(el, r)) continue;
    const s = getComputedStyle(el);
    const bg = hex(s.backgroundColor);
    if (bg) {
      const a = r.width * r.height; st(bg).maxArea = Math.max(stats[bg].maxArea, a); freq[bg] = (freq[bg] || 0) + 1;
      if (el.matches("a,button,[role=button],input[type=submit]")) st(bg).interactiveBg++;
    }
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1);
    if (hasText) { const c = hex(s.color); if (c) { st(c).textCount++; freq[c] = (freq[c] || 0) + 1; } }
    const bc = hex(s.borderTopColor); if (bc && parseFloat(s.borderTopWidth) > 0) freq[bc] = (freq[bc] || 0) + 1;
  }
  const colors = Object.entries(freq).sort((a, b) => b[1] - a[1]).map(([h]) => h);

  const type = (el, role) => { if (!el) return null; const s = getComputedStyle(el);
    return { role, fontFamily: s.fontFamily, fontWeight: s.fontWeight, fontSize: s.fontSize, letterSpacing: s.letterSpacing, lineHeight: s.lineHeight }; };
  const biggest = [...document.querySelectorAll("h1,h2,[class*=hero] *")].filter((e) => e.textContent.trim())
    .sort((a, b) => parseFloat(getComputedStyle(b).fontSize) - parseFloat(getComputedStyle(a).fontSize))[0];
  const typography = [type(biggest || document.querySelector("h1"), "display"), type(document.querySelector("h2") || document.querySelector("h1"), "heading"),
    type([...document.querySelectorAll("p")].find((p) => p.textContent.trim().length > 40) || document.body, "body")].filter(Boolean);

  const buttons = [];
  for (const el of document.querySelectorAll("a,button,[role=button]")) {
    const r = el.getBoundingClientRect(); if (!vis(el, r) || r.height < 28 || r.width < 60) continue;
    const s = getComputedStyle(el), bg = hex(s.backgroundColor), label = el.textContent.trim().replace(/\s+/g, " ");
    if (!bg || !label || label.length > 40 || bg === bodyBg) continue;
    buttons.push({ label, background: bg, color: hex(s.color), borderRadius: s.borderRadius, top: r.top + scrollY });
  }
  buttons.sort((a, b) => a.top - b.top);
  const radii = {};
  for (const el of document.querySelectorAll("body *")) { const v = getComputedStyle(el).borderTopLeftRadius; if (v && v !== "0px" && !v.includes("%") && parseFloat(v) < 100) radii[v] = (radii[v] || 0) + 1; }

  const headings = [...document.querySelectorAll("h1,h2,h3")].map((h) => ({ tag: h.tagName.toLowerCase(), text: h.textContent.trim().replace(/\s+/g, " ") })).filter((h) => h.text);

  // logo candidates: svgs and images in the header or anything named logo/brand/mark
  const logoSel = "header svg, header img, nav svg, nav img, [class*=logo] svg, [class*=logo] img, img[alt*=logo i], img[src*=logo i], img[src*=mark i], a[href='/'] svg, a[href='/'] img";
  const svgs = [], imgs = [];
  for (const el of document.querySelectorAll(logoSel)) {
    const r = el.getBoundingClientRect(); if (r.width < 16 || r.height < 12) continue;
    if (el.tagName.toLowerCase() === "svg") {
      const c = el.cloneNode(true);
      if (!c.getAttribute("xmlns")) c.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      const fill = getComputedStyle(el).color; if (fill && !c.getAttribute("fill")) c.setAttribute("fill", fill);
      c.setAttribute("width", Math.round(r.width)); c.setAttribute("height", Math.round(r.height));
      svgs.push(c.outerHTML.replace(/currentColor/g, fill));
    } else if (el.currentSrc || el.src) imgs.push(el.currentSrc || el.src);
  }
  const icons = [...document.querySelectorAll("link[rel*=icon]")].map((l) => l.href);
  const meta = (n) => document.querySelector(`meta[name="${n}"],meta[property="${n}"]`)?.content || "";
  return {
    tokens: { title: document.title, description: meta("description") || meta("og:description"), colors, colorStats: Object.values(stats), headings },
    styles: { typography, buttons: buttons.slice(0, 6).map(({ top, ...b }) => b), radius: Object.entries(radii).sort((a, b) => b[1] - a[1]).map(([v]) => v).slice(0, 4) },
    svgs: [...new Set(svgs)].slice(0, 8), imgs: [...new Set(imgs)].slice(0, 8), icons: [...new Set([...icons, meta("og:image")].filter(Boolean))],
    text: document.body.innerText,
  };
});

// logos, favicons and the og:image, fetched through the page's own context
m.svgs.forEach((s, i) => fs.writeFileSync(path.join(SVGS, `logo-${i + 1}.svg`), s));
const grab = async (u, name) => {
  try {
    const r = await ctx.request.get(u); if (!r.ok()) return;
    const ct = r.headers()["content-type"] || "";
    const ext = /svg/.test(ct) ? "svg" : /png/.test(ct) ? "png" : /jpe?g/.test(ct) ? "jpg" : /webp/.test(ct) ? "webp" : /icon/.test(ct) ? "ico" : null;
    if (ext && ext !== "ico") fs.writeFileSync(path.join(ASSETS, `${name}.${ext}`), await r.body());
  } catch {}
};
for (const [i, u] of m.imgs.entries()) await grab(u, `logo-img-${i + 1}`);
for (const [i, u] of m.icons.entries()) await grab(u, `icon-${i + 1}`);

// fonts: map each saved file to its @font-face family/weight/style; keep the Latin subset
const files = [];
for (const { url: cssUrl, text } of css) {
  for (const block of text.match(/@font-face\s*{[^}]*}/g) || []) {
    const g = (k) => (block.match(new RegExp(`${k}\\s*:\\s*([^;]+);`)) || [])[1]?.trim();
    const fam = (g("font-family") || "").replace(/["']/g, "");
    const range = g("unicode-range") || "";
    if (range && !/U\+0000-00FF|U\+0-FF|U\+0020-007F/i.test(range)) continue;
    for (const [, src] of (g("src") || "").matchAll(/url\(["']?([^"')]+)["']?\)/g)) {
      const abs = new URL(src, cssUrl).href, file = fontsByUrl.get(abs);
      if (!file) continue;
      const w = g("font-weight") || "400";
      files.push({ file, family: fam.replace(/^__|_[0-9a-f]{6}$/g, "").replace(/_/g, " ").trim(), rawFamily: fam,
        weight: w.split(/\s+/)[0], style: g("font-style") || "normal", isIcon: /icon|awesome|material/i.test(fam), variationAxes: /\s/.test(w) ? ["wght"] : [] });
      break;
    }
  }
}
for (const f of files) if (files.filter((x) => x.file === f.file).length > 1) f.variationAxes = ["wght"];

const writeJSON = (f, o) => fs.writeFileSync(path.join(EXT, f), JSON.stringify(o, null, 2));
writeJSON("tokens.json", m.tokens);
writeJSON("design-styles.json", m.styles);
writeJSON("fonts-manifest.json", { files });
fs.writeFileSync(path.join(EXT, "page.html"), await page.content());
fs.writeFileSync(path.join(EXT, "visible-text.txt"), m.text);
await browser.close();
console.log(JSON.stringify({ ok: true, url, out, screenshots: stops, images: images.size, fonts: files.length, logos: m.svgs.length + m.imgs.length, title: m.tokens.title }));
