import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'Memory Hub',
  description: 'Multi-tenant memory layer for AI agents: Postgres + pgvector, optional Qdrant, Bun.',
  lang: 'en-US',
  // Served from a project page on GitHub Pages; the deploy workflow sets the base.
  base: process.env.DOCS_BASE || '/',
  cleanUrls: true,
  lastUpdated: false,
  srcExclude: ['internal/**', 'plan/**'],
  ignoreDeadLinks: [
    /^https?:\/\//,
  ],
  themeConfig: {
    logo: '/logo.svg',
    search: {
      provider: 'local',
    },
    nav: [
      { text: 'Home', link: '/' },
      { text: 'System', link: '/SYSTEM' },
      { text: 'Study', link: '/STUDY' },
      { text: 'Operations', link: '/OPERATIONS' },
      { text: 'API', link: '/API' },
      { text: 'Architecture', link: '/ARCHITECTURE' },
      { text: 'OpenAPI', link: '/OPENAPI' },
    ],
    sidebar: [
      {
        text: 'Overview',
        items: [
          { text: 'Home', link: '/' },
          { text: 'Documentation index', link: '/README' },
          { text: 'System overview', link: '/SYSTEM' },
          { text: 'Operations', link: '/OPERATIONS' },
          { text: 'Observability', link: '/OBSERVABILITY' },
          { text: 'Architecture', link: '/ARCHITECTURE' },
          { text: 'Technical study (LoCoMo)', link: '/STUDY' },
        ],
      },
      {
        text: 'Usage and integration',
        items: [
          { text: 'API guide', link: '/API' },
          { text: 'OpenAPI 3.1', link: '/OPENAPI' },
          { text: 'TypeScript SDK', link: '/SDK' },
          { text: 'MCP server', link: '/MCP' },
          { text: 'Multi-agent', link: '/MULTI-AGENT' },
        ],
      },
      {
        text: 'Publishing',
        items: [
          { text: 'Packaging', link: '/PACKAGING' },
        ],
      },
    ],
    socialLinks: [
      { icon: 'github', link: 'https://github.com/jesuscorner/memory-hub' },
    ],
    footer: {
      message: 'Memory Hub documentation.',
      copyright: 'MIT',
    },
    outline: {
      level: [2, 3],
    },
    docFooter: {
      prev: 'Previous',
      next: 'Next',
    },
  },
})
