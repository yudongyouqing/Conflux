import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'Conflux',
  base: '/Conflux/',
  cleanUrls: true,
  lastUpdated: true,
  srcExclude: [
    'issue-drafts/**',
    'intent/**',
    'performance/**',
    'README.en.md',
  ],

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/Conflux/favicon.svg' }],
    ['meta', { name: 'theme-color', content: '#111115' }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'Conflux' }],
    ['meta', { property: 'og:title', content: 'Conflux — Local-First Multi-Agent Coding Workspace' }],
    [
      'meta',
      {
        property: 'og:description',
        content:
          'Every AI coding session, flowing into one local-first workspace. Unify Claude Code, Codex CLI, and Antigravity via MCP Peer Mesh, Mica bridge, and LAN/Tailscale federation.',
      },
    ],
    [
      'meta',
      {
        property: 'og:image',
        content: 'https://raw.githubusercontent.com/yudongyouqing/Conflux/main/docs/assets/conflux-social-preview.png',
      },
    ],
    ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
  ],

  themeConfig: {
    logo: '/favicon.svg',
    search: {
      provider: 'local',
    },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/yudongyouqing/Conflux' },
    ],
  },

  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      description: '让每一个 AI 编程会话，汇入同一个本地优先工作空间。',
      themeConfig: {
        nav: [
          { text: '快速开始', link: '/guide/getting-started' },
          { text: '核心架构', link: '/guide/architecture' },
          { text: '插件与 SDK', link: '/guide/plugins-and-sdk' },
          { text: 'MCP 与联邦', link: '/guide/mcp-and-cli' },
          {
            text: '运维文档',
            items: [
              { text: '新机环境搭建', link: '/SETUP' },
              { text: '迁移指南', link: '/MIGRATION' },
              { text: '故障排查', link: '/TROUBLESHOOTING' },
              { text: '性能基线', link: '/PERFORMANCE' },
            ],
          },
          { text: '更新日志', link: '/changelog' },
          { text: 'Releases', link: 'https://github.com/yudongyouqing/Conflux/releases' },
        ],
        sidebar: [
          {
            text: '指南',
            items: [
              { text: '快速开始', link: '/guide/getting-started' },
              { text: '核心能力与架构', link: '/guide/architecture' },
              { text: '插件系统与原生 SDK', link: '/guide/plugins-and-sdk' },
              { text: 'MCP 与 CLI 接入', link: '/guide/mcp-and-cli' },
              { text: '多机联邦与 Mica 桥接', link: '/guide/federation-and-mica' },
            ],
          },
          {
            text: '参考与维护',
            items: [
              { text: '新机环境搭建', link: '/SETUP' },
              { text: '迁移指南', link: '/MIGRATION' },
              { text: '故障排查', link: '/TROUBLESHOOTING' },
              { text: '性能基线', link: '/PERFORMANCE' },
              { text: '更新日志', link: '/changelog' },
            ],
          },
        ],
        outline: {
          label: '本页目录',
          level: [2, 3],
        },
        docFooter: {
          prev: '上一页',
          next: '下一页',
        },
        lastUpdated: {
          text: '最后更新于',
        },
        editLink: {
          pattern: 'https://github.com/yudongyouqing/Conflux/edit/dev/docs/:path',
          text: '在 GitHub 上编辑此页',
        },
        footer: {
          message: '基于 MIT 协议开源 · 零外部数据库、零托管控制平面的本地优先多智能体工作空间',
          copyright: 'Copyright © 2026 Conflux Contributors',
        },
      },
    },

    en: {
      label: 'English',
      lang: 'en-US',
      link: '/en/',
      description: 'Every AI coding session, flowing into one local-first workspace.',
      themeConfig: {
        nav: [
          { text: 'Quick Start', link: '/en/guide/getting-started' },
          { text: 'Architecture', link: '/en/guide/architecture' },
          { text: 'Plugins & SDK', link: '/en/guide/plugins-and-sdk' },
          { text: 'MCP & Federation', link: '/en/guide/mcp-and-cli' },
          {
            text: 'Reference',
            items: [
              { text: 'New Machine Setup', link: '/SETUP' },
              { text: 'Migration Guide', link: '/MIGRATION' },
              { text: 'Troubleshooting', link: '/TROUBLESHOOTING' },
              { text: 'Performance Baseline', link: '/PERFORMANCE' },
            ],
          },
          { text: 'Changelog', link: '/changelog' },
          { text: 'Releases', link: 'https://github.com/yudongyouqing/Conflux/releases' },
        ],
        sidebar: [
          {
            text: 'Guide',
            items: [
              { text: 'Quick Start', link: '/en/guide/getting-started' },
              { text: 'Core Capabilities & Architecture', link: '/en/guide/architecture' },
              { text: 'Plugins & Native SDK Parity', link: '/en/guide/plugins-and-sdk' },
              { text: 'MCP & CLI Integration', link: '/en/guide/mcp-and-cli' },
              { text: 'Federation & Mica Bridge', link: '/en/guide/federation-and-mica' },
            ],
          },
          {
            text: 'Reference & Operations',
            items: [
              { text: 'New Machine Setup', link: '/SETUP' },
              { text: 'Migration Guide', link: '/MIGRATION' },
              { text: 'Troubleshooting', link: '/TROUBLESHOOTING' },
              { text: 'Performance Baseline', link: '/PERFORMANCE' },
              { text: 'Changelog', link: '/changelog' },
            ],
          },
        ],
        outline: {
          label: 'On this page',
          level: [2, 3],
        },
        editLink: {
          pattern: 'https://github.com/yudongyouqing/Conflux/edit/dev/docs/:path',
          text: 'Edit this page on GitHub',
        },
        footer: {
          message: 'Released under the MIT License · Local-first multi-agent coding workspace',
          copyright: 'Copyright © 2026 Conflux Contributors',
        },
      },
    },
  },
})
