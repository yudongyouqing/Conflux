import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const API_TARGET = process.env.VITE_API_TARGET ?? "http://127.0.0.1:9527";

export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: "vendor-query",
              test: /node_modules[\\/]@tanstack[\\/]/,
              priority: 15,
            },
            {
              name: "vendor-markdown",
              test: /node_modules[\\/](react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|unified|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities)/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  resolve: {
    alias: {
      // Bundle the shared workspace package from TS source: the web app's
      // first RUNTIME import from it tripped rollup's CJS interop on the
      // tsc-emitted dist, and source aliasing keeps dev/build identical.
      "@conflux/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
    },
  },
  server: {
    port: 5173,
    // Mirrors the route prefixes actually registered in
    // apps/server/src/http/routes/*.ts — dev-only; the packaged app is served
    // same-origin by the API server itself.
    proxy: {
      "/workspace": API_TARGET,
      "/projects": API_TARGET,
      "/threads": API_TARGET,
      "/transcripts": API_TARGET,
      "/rooms": API_TARGET,
      "/mesh": API_TARGET,
      "/system": API_TARGET,
      "/live": API_TARGET,
      "/workflows": API_TARGET,
      "/workflow-runs": API_TARGET,
      "/workflow-steps": API_TARGET,
      "/templates": API_TARGET,
      "/approvals": API_TARGET,
      "/graph": API_TARGET,
      "/messages": API_TARGET,
      "/context": API_TARGET,
      "/handoff": API_TARGET,
      "/mcp": API_TARGET,
      "/settings": API_TARGET,
      "/healthz": API_TARGET,
      "/docs": API_TARGET,
      "/runtimes": API_TARGET,
      "/mica": API_TARGET,
      "/skills": API_TARGET,
      "/plugins": API_TARGET,
      "/tools": API_TARGET,
      "/appearance": API_TARGET,
      "/federation": API_TARGET,
    },
  },
});
