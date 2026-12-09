#!/usr/bin/env node
/**
 * Single-source Conflux brand icon generator.
 *
 * Generates all desktop (macOS HIG .icns, macOS status bar template PNG,
 * Windows multi-size .ico, Tauri PNG set), Web (favicon.svg, favicon.ico,
 * apple-touch-icon.png), and GitHub social preview assets from one charcoal-
 * gradient C-mark vector definition.
 *
 * Usage:
 *   node scripts/generate-icons.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TAURI_ICONS = join(ROOT, "apps/desktop-tauri/src-tauri/icons");
const WEB_PUBLIC = join(ROOT, "apps/web/public");
const SOCIAL_PREVIEW = join(ROOT, "docs/assets/conflux-social-preview.png");

const C_MARK_PATHS = [
  "M 195.88 60.12",
  "A 96 96 0 1 0 195.88 195.88",
  "L 164.77 164.77",
  "A 52 52 0 1 1 164.77 91.23",
  "Z",
].join(" ");

/**
 * Render the charcoal-gradient Conflux app mark SVG on a 256x256 viewBox.
 * - `higPadding`: adds ~10% outer margin + soft drop shadow per macOS HIG.
 * - `square`: full-bleed square for iOS apple-touch-icon (iOS masks corners).
 */
export function buildAppIconSvg({ higPadding = false, square = false, rim = true } = {}) {
  const pad = higPadding ? 25.6 : 0;
  const box = 256 - pad * 2;
  const rx = square ? 0 : +(box * 0.225).toFixed(2);
  const innerScale = +((box / 256) * 0.78).toFixed(4);
  const offset = +((256 - 256 * innerScale) / 2).toFixed(2);
  const rimInset = rim && !square ? 1 : 0;

  const filterDef = higPadding
    ? `
    <filter id="cfx-shadow" x="-15%" y="-15%" width="130%" height="135%">
      <feDropShadow dx="0" dy="6" stdDeviation="6" flood-color="#000000" flood-opacity="0.34"/>
    </filter>`
    : "";

  const rimEl =
    rim && !square
      ? `<rect x="${(pad + rimInset).toFixed(2)}" y="${(pad + rimInset).toFixed(2)}" width="${(box - rimInset * 2).toFixed(2)}" height="${(box - rimInset * 2).toFixed(2)}" rx="${Math.max(0, rx - rimInset).toFixed(2)}" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="2"/>`
      : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <title>Conflux</title>
  <defs>
    <linearGradient id="cfx-bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#27272E"/>
      <stop offset="100%" stop-color="#111114"/>
    </linearGradient>${filterDef}
  </defs>
  <rect x="${pad}" y="${pad}" width="${box}" height="${box}" rx="${rx}" fill="url(#cfx-bg)"${higPadding ? ' filter="url(#cfx-shadow)"' : ""}/>
  ${rimEl}
  <g transform="translate(${offset} ${offset}) scale(${innerScale})" fill="#FFFFFF">
    <path d="${C_MARK_PATHS}"/>
    <circle cx="198" cy="128" r="24"/>
  </g>
</svg>
`;
}

/**
 * Monochrome transparent template SVG for macOS status bar (`icon_as_template(true)`).
 * Pure black glyph with optical margin so macOS automatically tints it for light/dark menu bars.
 */
export function buildTrayTemplateSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <title>Conflux</title>
  <g transform="translate(24 24) scale(0.8125)" fill="#000000">
    <path d="${C_MARK_PATHS}"/>
    <circle cx="198" cy="128" r="24"/>
  </g>
</svg>
`;
}

/**
 * Encode an array of `{ size, png: Buffer }` entries into a standard Windows `.ico` buffer
 * using PNG payloads (supported natively on Windows Vista+ and all modern browsers).
 */
export function encodeIco(entries) {
  const count = entries.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + count * dirEntrySize;
  const parts = [];

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(count, 4);
  parts.push(header);

  for (const { size, png } of entries) {
    const entry = Buffer.alloc(dirEntrySize);
    const dimByte = size >= 256 ? 0 : size;
    entry.writeUInt8(dimByte, 0);
    entry.writeUInt8(dimByte, 1);
    entry.writeUInt8(0, 2); // color palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    parts.push(entry);
    offset += png.length;
  }

  for (const { png } of entries) {
    parts.push(png);
  }
  return Buffer.concat(parts);
}

async function renderSvgToPng(page, svg, width, height = width) {
  await page.setContent(
    `<!doctype html><html><head><style>
      html,body{margin:0;padding:0;background:transparent;overflow:hidden}
      #icon-target{width:${width}px;height:${height}px;overflow:hidden}
      #icon-target svg{display:block;width:${width}px;height:${height}px}
    </style></head><body><div id="icon-target">${svg}</div></body></html>`,
    { waitUntil: "load" },
  );
  return await page.locator("#icon-target").screenshot({ type: "png", omitBackground: true });
}

async function renderSocialPreviewPng(page) {
  const width = 1280;
  const height = 640;
  const markSvg = buildAppIconSvg({ higPadding: false, square: false, rim: true });
  await page.setViewportSize({ width, height });
  await page.setContent(
    `<!doctype html><html><head><style>
      *{box-sizing:border-box}
      html,body{
        margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;
        background:
          radial-gradient(circle at 20% 22%, rgba(129,140,248,0.16), transparent 52%),
          radial-gradient(circle at 82% 78%, rgba(34,197,94,0.11), transparent 52%),
          #0d0d10;
        color:#f4f4f5;
        font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","IBM Plex Sans","Segoe UI",sans-serif;
        display:flex;align-items:center;justify-content:center;position:relative;
      }
      body::before{
        content:"";position:absolute;inset:0;
        background-image:radial-gradient(rgba(244,244,245,0.09) 1.25px, transparent 1.25px);
        background-size:28px 28px;
      }
      .wrap{position:relative;z-index:1;display:flex;align-items:center;gap:48px}
      .mark{width:176px;height:176px;filter:drop-shadow(0 18px 40px rgba(0,0,0,0.5))}
      .mark svg{width:176px;height:176px;display:block}
      .title{font-size:84px;font-weight:700;letter-spacing:-0.035em;line-height:1.05;margin:0}
      .sub{
        margin-top:18px;font-size:24px;font-weight:500;letter-spacing:0.01em;
        color:rgba(244,244,245,0.68);
        font-family:"SF Mono","IBM Plex Mono",ui-monospace,Menlo,monospace;
      }
    </style></head><body>
      <div class="wrap">
        <div class="mark">${markSvg}</div>
        <div>
          <h1 class="title">Conflux</h1>
          <div class="sub">Personal Agent Mesh · Claude · Codex · Antigravity</div>
        </div>
      </div>
    </body></html>`,
    { waitUntil: "load" },
  );
  return await page.screenshot({ type: "png", omitBackground: false });
}

async function launchChromium() {
  for (const opts of [{}, { channel: "chrome" }, { channel: "msedge" }]) {
    try {
      return await chromium.launch(opts);
    } catch {
      // Try next available Chromium channel
    }
  }
  throw new Error("No Playwright Chromium or system Chrome/Edge browser available.");
}

async function main() {
  mkdirSync(TAURI_ICONS, { recursive: true });
  mkdirSync(WEB_PUBLIC, { recursive: true });
  mkdirSync(dirname(SOCIAL_PREVIEW), { recursive: true });

  const faviconSvg = buildAppIconSvg({ higPadding: false, square: false, rim: true });
  const macDockSvg = buildAppIconSvg({ higPadding: true, square: false, rim: true });
  const appleTouchSvg = buildAppIconSvg({ higPadding: false, square: true, rim: false });
  const trayTemplateSvg = buildTrayTemplateSvg();

  // 1. Write canonical Web favicon.svg
  writeFileSync(join(WEB_PUBLIC, "favicon.svg"), faviconSvg, "utf8");

  const browser = await launchChromium();
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 1280 },
      deviceScaleFactor: 1,
    });

    // 2. Desktop PNG set (32, 128, 256, 512)
    const pngCache = new Map();
    const getAppPng = async (size) => {
      if (!pngCache.has(size)) {
        pngCache.set(size, await renderSvgToPng(page, faviconSvg, size));
      }
      return pngCache.get(size);
    };

    writeFileSync(join(TAURI_ICONS, "32x32.png"), await getAppPng(32));
    writeFileSync(join(TAURI_ICONS, "128x128.png"), await getAppPng(128));
    writeFileSync(join(TAURI_ICONS, "128x128@2x.png"), await getAppPng(256));
    writeFileSync(join(TAURI_ICONS, "icon.png"), await getAppPng(512));

    // 3. macOS menu bar Template tray icon (44x44 @2x Retina)
    const trayPng = await renderSvgToPng(page, trayTemplateSvg, 44);
    writeFileSync(join(TAURI_ICONS, "tray-template.png"), trayPng);

    // 4. Windows multi-size icon.ico (16..256) & Web favicon.ico (16/32/48)
    const winSizes = [16, 24, 32, 48, 64, 128, 256];
    const winEntries = [];
    for (const size of winSizes) {
      winEntries.push({ size, png: await getAppPng(size) });
    }
    writeFileSync(join(TAURI_ICONS, "icon.ico"), encodeIco(winEntries));

    const favEntries = [];
    for (const size of [16, 32, 48]) {
      favEntries.push({ size, png: await getAppPng(size) });
    }
    writeFileSync(join(WEB_PUBLIC, "favicon.ico"), encodeIco(favEntries));

    // 5. iOS apple-touch-icon.png (180x180 square full-bleed)
    const touchPng = await renderSvgToPng(page, appleTouchSvg, 180);
    writeFileSync(join(WEB_PUBLIC, "apple-touch-icon.png"), touchPng);

    // 6. macOS HIG .icns (10% padding + shadow) via iconutil on macOS
    if (process.platform === "darwin") {
      const tmpRoot = mkdtempSync(join(tmpdir(), "cfx-iconset-"));
      const iconsetDir = join(tmpRoot, "Conflux.iconset");
      mkdirSync(iconsetDir, { recursive: true });
      try {
        const macEntries = [
          ["icon_16x16.png", 16],
          ["icon_16x16@2x.png", 32],
          ["icon_32x32.png", 32],
          ["icon_32x32@2x.png", 64],
          ["icon_128x128.png", 128],
          ["icon_128x128@2x.png", 256],
          ["icon_256x256.png", 256],
          ["icon_256x256@2x.png", 512],
          ["icon_512x512.png", 512],
          ["icon_512x512@2x.png", 1024],
        ];
        const macPngCache = new Map();
        for (const [filename, size] of macEntries) {
          if (!macPngCache.has(size)) {
            macPngCache.set(size, await renderSvgToPng(page, macDockSvg, size));
          }
          writeFileSync(join(iconsetDir, filename), macPngCache.get(size));
        }
        execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", join(TAURI_ICONS, "icon.icns")], {
          stdio: "inherit",
        });
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    } else {
      console.warn("Skipping icon.icns generation (iconutil is only available on macOS)");
    }

    // 7. GitHub social preview (1280x640)
    writeFileSync(SOCIAL_PREVIEW, await renderSocialPreviewPng(page));
  } finally {
    await browser.close();
  }

  console.log("Generated all Conflux brand icons cleanly.");
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
