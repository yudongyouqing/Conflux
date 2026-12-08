/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        /** 品牌文字色：蓝黑，呼应图拓扑画布的 navy 与 banner。
         *  令牌以 rgb 通道三元组存于 CSS 变量（:root），主题可运行时覆盖。 */
        ink: {
          DEFAULT: "rgb(var(--tk-ink) / <alpha-value>)",
          // Metadata remains legible over panels and active row fills.
          muted: "rgb(var(--tk-ink) / 0.76)",
          faint: "rgb(var(--tk-ink) / 0.66)",
        },
        /** 四层炭黑/浅灰表面：rail → paper → surface → elev */
        rail: "rgb(var(--tk-rail) / <alpha-value>)",
        paper: "rgb(var(--tk-paper) / <alpha-value>)",
        surface: "rgb(var(--tk-surface) / <alpha-value>)",
        elev: "rgb(var(--tk-elev) / <alpha-value>)",
        /** 模态遮罩专用近黑色板（不随 ink 翻转）；组件侧用 .cfx-scrim 携带主题化的透明度与模糊。 */
        scrim: "rgb(var(--tk-scrim) / <alpha-value>)",
        line: {
          DEFAULT: "rgb(var(--tk-line) / <alpha-value>)",
          strong: "rgb(var(--tk-line-strong) / <alpha-value>)",
        },
        /** 行级内嵌色块：替代"列表项 = 描边卡片"的分层方式。
         *  ink 随主题翻转，浅色=淡墨渍 / 深色=淡白提亮，两端通用 */
        tile: {
          DEFAULT: "rgb(var(--tk-ink) / 0.035)",
          hover: "rgb(var(--tk-ink) / 0.06)",
          active: "rgb(var(--tk-ink) / 0.09)",
        },
        /** 唯一强调色：汇流蓝；状态色单独表达运行状态。 */
        accent: {
          DEFAULT: "rgb(var(--tk-accent) / <alpha-value>)",
          deep: "rgb(var(--tk-accent-deep) / <alpha-value>)",
          soft: "rgb(var(--tk-accent-soft) / <alpha-value>)",
        },
        "on-accent": "rgb(var(--tk-on-accent) / <alpha-value>)",
        success: {
          DEFAULT: "rgb(var(--tk-success) / <alpha-value>)",
          soft: "rgb(var(--tk-success-soft) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "rgb(var(--tk-warning) / <alpha-value>)",
          soft: "rgb(var(--tk-warning-soft) / <alpha-value>)",
        },
        danger: {
          DEFAULT: "rgb(var(--tk-danger) / <alpha-value>)",
          soft: "rgb(var(--tk-danger-soft) / <alpha-value>)",
        },
        info: {
          DEFAULT: "rgb(var(--tk-info) / <alpha-value>)",
          soft: "rgb(var(--tk-info-soft) / <alpha-value>)",
        },
        neutral: {
          DEFAULT: "rgb(var(--tk-neutral) / <alpha-value>)",
          soft: "rgb(var(--tk-neutral-soft) / <alpha-value>)",
        },
      },
      /** 动效节拍：transition-* 不写时长即走这组默认 */
      transitionDuration: {
        DEFAULT: "200ms",
        "motion-fast": "150ms",
        "motion-slow": "300ms",
      },
      transitionTimingFunction: {
        DEFAULT: "cubic-bezier(0.16, 1, 0.3, 1)",
        "in-expo": "cubic-bezier(0.64, 0, 0.78, 0)",
      },
      /** 半步字阶：11px 微标签地板，12px 起用于列表正文。 */
      fontSize: {
        "2xs": ["11px", { lineHeight: "15px" }],
        "md-plus": ["13.5px", { lineHeight: "19px" }],
        "base-plus": ["15px", { lineHeight: "22px" }],
      },
      fontFamily: {
        sans: [
          '"IBM Plex Sans"',
          '"PingFang SC"',
          '"HarmonyOS Sans SC"',
          '"Segoe UI"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          "system-ui",
          "sans-serif",
        ],
        /** mono 只用于真的终端数据（id/路径/代码/会话名），不做装饰 */
        mono: ['"IBM Plex Mono"', '"Cascadia Mono"', "Consolas", "monospace"],
      },
      /** 阴影只给浮起物：卡片静态无影或极浅，浮层/拖拽/选中才升级。
       *  指向 index.css 的主题变量，浅色柔和中性 / 深色深黑 + 顶部高光边。 */
      boxShadow: {
        card: "var(--shadow-card)",
        raised: "var(--shadow-raised)",
        overlay: "var(--shadow-overlay)",
      },
    },
  },
  plugins: [],
};
