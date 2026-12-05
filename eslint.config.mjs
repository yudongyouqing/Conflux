import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/*.cjs", "**/*.mjs"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["apps/server/src/**/*.ts", "apps/web/src/**/*.ts", "apps/web/src/**/*.tsx", "packages/shared/src/**/*.ts"],
    rules: {
      "prefer-const": ["error", { "ignoreReadBeforeAssign": true }],
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": ["warn", { "argsIgnorePattern": "^_", "varsIgnorePattern": "^_", "destructuredArrayIgnorePattern": "^_" }],
    },
  },
  // MCP stdio protocol owns stdout: core and MCP modules must log via the pino stderr logger.
  {
    files: ["apps/server/src/mcp/**/*.ts", "apps/server/src/core/**/*.ts"],
    rules: {
      "no-console": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.object.name='process'][callee.object.property.name='stdout'][callee.property.name='write']",
          message: "Do not write to process.stdout in core/mcp modules; stdout is reserved for MCP JSON-RPC.",
        },
      ],
    },
  },
  // Core is the single source of business rules and must use shell-free subprocess execution.
  {
    files: ["apps/server/src/core/**/*.ts"],
    ignores: ["apps/server/src/core/workspace-tools.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:child_process",
              importNames: ["exec", "execSync"],
              message: "Use shell-free execFile/spawn with shell: false instead of exec/execSync.",
            },
            {
              name: "child_process",
              importNames: ["exec", "execSync"],
              message: "Use shell-free execFile/spawn with shell: false instead of exec/execSync.",
            },
          ],
          patterns: [
            {
              group: ["../http/*", "../../http/*", "../cli/*", "../../cli/*", "../mcp/*", "../../mcp/*"],
              message: "Core modules must not import from HTTP, CLI, or MCP adapter layers.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.object.name='process'][callee.object.property.name='stdout'][callee.property.name='write']",
          message: "Do not write to process.stdout in core/mcp modules; stdout is reserved for MCP JSON-RPC.",
        },
        {
          selector: "Property[key.name='shell'][value.value=true]",
          message: "Subprocess calls in core must set shell: false to prevent command injection.",
        },
      ],
    },
  },
  // Standard REST routes must use ctx.sendHttpError for 404 responses so error envelopes stay uniform.
  {
    files: [
      "apps/server/src/http/routes/threads.ts",
      "apps/server/src/http/routes/projects.ts",
      "apps/server/src/http/routes/rooms.ts",
      "apps/server/src/http/routes/workflows.ts",
      "apps/server/src/http/routes/mesh.ts",
      "apps/server/src/http/routes/mica.ts",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='code'][arguments.0.value=404]",
          message: "Use ctx.sendHttpError(reply, 404, ...) instead of hand-rolling 404 payloads.",
        },
      ],
    },
  },
);
