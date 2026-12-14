# @conflux/plugin-sdk

Lightweight, zero-dependency authoring kit for **executable Conflux plugins**.

Executable plugins are pre-bundled standard ESM modules (`dist/index.mjs`)
loaded inside the isolated Conflux Node.js Extension Host child process over
JSON-RPC 2.0. This package provides the types (and the `definePlugin` helper)
used to author them:

```js
import { definePlugin } from "@conflux/plugin-sdk";

export default definePlugin({
  id: "conflux.github",
  name: "GitHub 工具",
  version: "1.0.0",
  tools: [
    {
      name: "github.list_prs",
      title: "列出 Pull Requests",
      description: "列出仓库的开放 PR",
      riskLevel: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async handler(input, ctx) {
        const token = await ctx.secrets.get("token");
        const res = await ctx.http.fetch("https://api.github.com/...", {
          headers: token ? { authorization: `Bearer ${token}` } : {},
        });
        return { output: JSON.parse(res.bodyText) };
      },
    },
  ],
});
```

All runtime capabilities (`ctx.secrets`, `ctx.settings`, `ctx.workspace`,
`ctx.http`, `ctx.log`) are host-mediated: the Extension Host enforces manifest
`permissions` (for example `network:<origin-prefix>`), workspace trust, masked
secret storage, and routes logs to the Conflux stderr logger. Plugin code must
never read secrets from ambient environment variables directly — declare an
`envFallback` in `conflux-plugin.json` instead.
