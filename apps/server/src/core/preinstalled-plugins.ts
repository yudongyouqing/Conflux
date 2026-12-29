import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginManifest } from "@conflux/shared";

/**
 * 预装外观包目录（出厂自带的「主题包 / 皮肤包 / 背景包」）。
 *
 * 这些包不是特权代码：manifest 与资源文件和第三方插件走完全相同的校验管线，
 * 首次扫描时物化到全局插件根目录（~/.muiltchat/plugins/<id>），随插件市场分发，
 * 可禁用、可卸载，卸载后随时从市场恢复安装。市场只负责把这份目录曝光成条目，
 * 真正的启用/禁用/删除全部复用既有的插件引擎。
 */
export interface PreinstalledPackDef {
  manifest: PluginManifest;
  /** 相对插件根目录的附带文件：CSS 与背景 SVG 资源（text 内容即可完整物化）。 */
  files: Record<string, string>;
}

const TOKYO_NIGHT_CSS = [
  "/* Tokyo Night Storm — subtle scrollbar & selection polish */",
  "::selection { background: #7aa2f7; color: #1a1b26; }",
  "::-webkit-scrollbar { width: 10px; height: 10px; }",
  "::-webkit-scrollbar-thumb { background: #3b4261; border-radius: 6px; }",
  "::-webkit-scrollbar-thumb:hover { background: #565f89; }",
  "::-webkit-scrollbar-track { background: transparent; }",
  "::-webkit-scrollbar-corner { background: transparent; }",
  "",
].join("\n");

const ROSE_PINE_CSS = [
  "/* Rosé Pine Dawn — subtle scrollbar & selection polish */",
  "::selection { background: #907aa9; color: #faf4ed; }",
  "::-webkit-scrollbar { width: 10px; height: 10px; }",
  "::-webkit-scrollbar-thumb { background: #e3d9d0; border-radius: 6px; }",
  "::-webkit-scrollbar-thumb:hover { background: #c3b7bf; }",
  "::-webkit-scrollbar-track { background: transparent; }",
  "::-webkit-scrollbar-corner { background: transparent; }",
  "",
].join("\n");

// 纯净的渐变 SVG：无脚本、无外链、无事件处理器，size 只有几百字节。
const DAWN_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">',
  '  <defs>',
  '    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">',
  '      <stop offset="0" stop-color="#243b6b"/>',
  '      <stop offset="0.52" stop-color="#4a6ea9"/>',
  '      <stop offset="0.78" stop-color="#d99a7b"/>',
  '      <stop offset="1" stop-color="#f2c9a0"/>',
  "    </linearGradient>",
  "  </defs>",
  '  <rect width="1600" height="900" fill="url(#sky)"/>',
  '  <circle cx="1180" cy="620" r="96" fill="#ffe3c2" opacity="0.92"/>',
  "</svg>",
  "",
].join("\n");

const AURORA_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">',
  "  <defs>",
  '    <linearGradient id="night" x1="0" y1="0" x2="0" y2="1">',
  '      <stop offset="0" stop-color="#0b1023"/>',
  '      <stop offset="0.62" stop-color="#123052"/>',
  '      <stop offset="1" stop-color="#1b4a5a"/>',
  "    </linearGradient>",
  '    <linearGradient id="veil" x1="0" y1="0" x2="0" y2="1">',
  '      <stop offset="0" stop-color="#3de3a0" stop-opacity="0.42"/>',
  '      <stop offset="0.7" stop-color="#37b7d4" stop-opacity="0.16"/>',
  '      <stop offset="1" stop-color="#37b7d4" stop-opacity="0"/>',
  "    </linearGradient>",
  "  </defs>",
  '  <rect width="1600" height="900" fill="url(#night)"/>',
  '  <path d="M-40 620 Q 320 120 640 420 T 1660 300 L 1660 900 L -40 900 Z" fill="url(#veil)"/>',
  "</svg>",
  "",
].join("\n");

const MIST_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">',
  "  <defs>",
  '    <linearGradient id="haze" x1="0" y1="0" x2="1" y2="1">',
  '      <stop offset="0" stop-color="#dfe8ee"/>',
  '      <stop offset="0.5" stop-color="#c8d6df"/>',
  '      <stop offset="1" stop-color="#eef1f2"/>',
  "    </linearGradient>",
  "  </defs>",
  '  <rect width="1600" height="900" fill="url(#haze)"/>',
  '  <ellipse cx="500" cy="250" rx="520" ry="150" fill="#f6f8fa" opacity="0.7"/>',
  '  <ellipse cx="1150" cy="700" rx="620" ry="170" fill="#e6ecf0" opacity="0.8"/>',
  "</svg>",
  "",
].join("\n");

export const PREINSTALLED_PACKS: PreinstalledPackDef[] = [
  {
    manifest: {
      id: "conflux.theme-pack",
      name: "Conflux 主题包",
      version: "1.0.0",
      description:
        "出厂主题套件：浅色、汇流蓝、海洋深处、森林树冠、指挥台深色、终端蓝黑，以及东京夜色风暴与玫瑰松林晨光两套带润色样式的主题。",
      author: "Conflux",
      kind: "declarative",
      category: "theme",
      permissions: ["appearance:themes"],
      contributes: {
        themes: [
          {
            id: "light",
            label: "浅色",
            appearance: "light",
            colors: {
              ink: "#121216",
              rail: "#f3f3f6",
              paper: "#f9f9fb",
              surface: "#ffffff",
              elev: "#f4f4f7",
              line: "#eaebf0",
              lineStrong: "#d6d8e0",
              accent: "#121216",
              accentDeep: "#000000",
              accentSoft: "#ecedf2",
              success: "#15803d",
              successSoft: "#dcfce7",
              warning: "#b45309",
              warningSoft: "#fef3c7",
              danger: "#b91c1c",
              dangerSoft: "#fee2e2",
              info: "#4f46e5",
              infoSoft: "#eef2ff",
              neutral: "#71717a",
              neutralSoft: "#f4f4f5",
            },
          },
          {
            id: "conflux-blue",
            label: "汇流蓝",
            appearance: "light",
            colors: {
              ink: "#111827",
              rail: "#eceef3",
              paper: "#f7f8fa",
              surface: "#ffffff",
              elev: "#f0f1f6",
              line: "#e6e8ee",
              lineStrong: "#cdd2df",
              accent: "#4353ff",
              accentDeep: "#3341e0",
              accentSoft: "#eef0ff",
              success: "#15803d",
              successSoft: "#dcfce7",
              warning: "#b45309",
              warningSoft: "#fef3c7",
              danger: "#b91c1c",
              dangerSoft: "#fee2e2",
              info: "#0ea5e9",
              infoSoft: "#e0f2fe",
              neutral: "#71717a",
              neutralSoft: "#f4f4f5",
            },
          },
          {
            id: "ocean-deep",
            label: "海洋深处",
            appearance: "light",
            colors: {
              ink: "#0f2440",
              rail: "#e2ecf3",
              paper: "#eef4f8",
              surface: "#ffffff",
              elev: "#eaf2f7",
              line: "#d8e3ec",
              lineStrong: "#b9cbdc",
              accent: "#0e7490",
              accentDeep: "#0b5a6e",
              accentSoft: "#e0f2f7",
              success: "#15803d",
              successSoft: "#dcfce7",
              warning: "#b45309",
              warningSoft: "#fef3c7",
              danger: "#b91c1c",
              dangerSoft: "#fee2e2",
              info: "#4f46e5",
              infoSoft: "#eef2ff",
              neutral: "#71717a",
              neutralSoft: "#f4f4f5",
            },
          },
          {
            id: "forest-canopy",
            label: "森林树冠",
            appearance: "light",
            colors: {
              ink: "#1d2a20",
              rail: "#e6efe6",
              paper: "#f1f6f1",
              surface: "#ffffff",
              elev: "#ebf3eb",
              line: "#dce7dc",
              lineStrong: "#b9cdb9",
              accent: "#2f6b4f",
              accentDeep: "#24523c",
              accentSoft: "#e3f0e6",
              success: "#15803d",
              successSoft: "#dcfce7",
              warning: "#b45309",
              warningSoft: "#fef3c7",
              danger: "#b91c1c",
              dangerSoft: "#fee2e2",
              info: "#4f46e5",
              infoSoft: "#eef2ff",
              neutral: "#71717a",
              neutralSoft: "#f4f4f5",
            },
          },
          {
            id: "command-deck",
            label: "指挥台深色",
            appearance: "dark",
            colors: {
              ink: "#f1f5f9",
              rail: "#0b0d11",
              paper: "#0e1015",
              surface: "#171a23",
              elev: "#1d2230",
              line: "#232836",
              lineStrong: "#323a4e",
              accent: "#10b981",
              accentDeep: "#059669",
              accentSoft: "#10362c",
              success: "#22c55e",
              successSoft: "#142c1e",
              warning: "#f59e0b",
              warningSoft: "#362710",
              danger: "#f87171",
              dangerSoft: "#38171a",
              info: "#818cf8",
              infoSoft: "#1e213e",
              neutral: "#a1a1aa",
              neutralSoft: "#27272e",
            },
          },
          {
            id: "terminal-midnight",
            label: "终端蓝黑",
            appearance: "dark",
            colors: {
              ink: "#eceff5",
              rail: "#080a0e",
              paper: "#0b0d12",
              surface: "#12151e",
              elev: "#181c28",
              line: "#1f2432",
              lineStrong: "#2f374a",
              accent: "#7e8cff",
              accentDeep: "#6978ff",
              accentSoft: "#1b203a",
              success: "#22c55e",
              successSoft: "#142c1e",
              warning: "#f59e0b",
              warningSoft: "#362710",
              danger: "#f87171",
              dangerSoft: "#38171a",
              info: "#38bdf8",
              infoSoft: "#0e2733",
              neutral: "#a1a1aa",
              neutralSoft: "#27272e",
            },
          },
          {
            id: "tokyo-night-storm",
            label: "Tokyo Night Storm",
            appearance: "dark",
            colors: {
              ink: "#a9b1d6",
              rail: "#1f2335",
              paper: "#24283b",
              surface: "#2f334d",
              elev: "#383d59",
              line: "#3b4261",
              lineStrong: "#565f89",
              accent: "#7aa2f7",
              accentDeep: "#5d7fd6",
              accentSoft: "#2b3a5e",
              success: "#9ece6a",
              successSoft: "#273629",
              warning: "#e0af68",
              warningSoft: "#3b3324",
              danger: "#f7768e",
              dangerSoft: "#432838",
              info: "#7dcfff",
              infoSoft: "#243549",
              neutral: "#787fa8",
              neutralSoft: "#2c3149",
            },
            cssFile: "styles-tokyo-night.css",
          },
          {
            id: "rose-pine-dawn",
            label: "Rosé Pine Dawn",
            appearance: "light",
            colors: {
              ink: "#575279",
              rail: "#f2e9e1",
              paper: "#faf4ed",
              surface: "#fffaf3",
              elev: "#f5efe7",
              line: "#e3d9d0",
              lineStrong: "#c3b7bf",
              accent: "#907aa9",
              accentDeep: "#735f96",
              accentSoft: "#ece3f5",
              success: "#2e7d5b",
              successSoft: "#dcefe6",
              warning: "#ea9d34",
              warningSoft: "#f7ead4",
              danger: "#b4637a",
              dangerSoft: "#f4dde3",
              info: "#56949f",
              infoSoft: "#ddeeef",
              neutral: "#9893a5",
              neutralSoft: "#efeae2",
            },
            cssFile: "styles-rose-pine.css",
          },
        ],
      },
    },
    files: {
      "styles-tokyo-night.css": TOKYO_NIGHT_CSS,
      "styles-rose-pine.css": ROSE_PINE_CSS,
    },
  },
  {
    manifest: {
      id: "conflux.skin-pack",
      name: "Conflux 皮肤包",
      version: "1.0.0",
      description: "出厂会话皮肤：磨砂玻璃、细线卡片与柔和圆润；消息与输入框圆角预设仍由基线提供，可单独调整。",
      author: "Conflux",
      kind: "declarative",
      category: "skin",
      permissions: ["appearance:skins"],
      contributes: {
        skins: [
          { id: "glass", label: "磨砂玻璃", style: "glass" },
          { id: "bordered", label: "细线卡片", style: "bordered" },
          { id: "soft", label: "柔和圆润", style: "soft" },
        ],
      },
    },
    files: {},
  },
  {
    manifest: {
      id: "conflux.backdrop-pack",
      name: "Conflux 背景包",
      version: "1.0.0",
      description: "出厂工作区背景：黎明、极光与晨雾三组轻量渐变，自带遮罩与模糊预设。",
      author: "Conflux",
      kind: "declarative",
      category: "backdrop",
      permissions: ["appearance:backdrops"],
      contributes: {
        backdrops: [
          {
            id: "dawn",
            label: "黎明",
            asset: "backdrops/dawn.svg",
            kind: "image",
            mime: "image/svg+xml",
            scrimOpacity: 62,
          },
          {
            id: "aurora",
            label: "极光",
            asset: "backdrops/aurora.svg",
            kind: "image",
            mime: "image/svg+xml",
            scrimOpacity: 55,
            mediaBlur: 0,
          },
          {
            id: "mist",
            label: "晨雾",
            asset: "backdrops/mist.svg",
            kind: "image",
            mime: "image/svg+xml",
            scrimOpacity: 42,
          },
        ],
      },
    },
    files: {
      "backdrops/dawn.svg": DAWN_SVG,
      "backdrops/aurora.svg": AURORA_SVG,
      "backdrops/mist.svg": MIST_SVG,
    },
  },
];

export function preinstalledPackIds(): Set<string> {
  return new Set(PREINSTALLED_PACKS.map((pack) => pack.manifest.id));
}

/** 计算一个预装包物化后占用的大致字节数（市场条目展示用）。 */
export function preinstalledPackSizeBytes(def: PreinstalledPackDef): number {
  const manifestBytes = Buffer.byteLength(JSON.stringify(def.manifest), "utf8");
  const fileBytes = Object.entries(def.files).reduce(
    (sum, [path, content]) => sum + Buffer.byteLength(path, "utf8") + Buffer.byteLength(content, "utf8"),
    0,
  );
  return manifestBytes + fileBytes;
}

// 原子度物化：全部写进 <globalRoot>/<id>/，缺 manifest 才补，其余文件每次对齐覆盖，
// 保证版本升级时附带的资源文件也随之更新（用户对包的启用/禁用状态不落盘在目录里）。
export function materializePreinstalledPack(globalRoot: string, def: PreinstalledPackDef): void {
  const dir = join(globalRoot, def.manifest.id);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "conflux-plugin.json"))) {
    writeFileSync(join(dir, "conflux-plugin.json"), `${JSON.stringify(def.manifest, null, 2)}\n`, "utf8");
  }
  for (const [relPath, content] of Object.entries(def.files)) {
    const target = join(dir, relPath);
    mkdirSync(join(target, ".."), { recursive: true });
    if (!existsSync(target)) {
      writeFileSync(target, content, "utf8");
    }
  }
}