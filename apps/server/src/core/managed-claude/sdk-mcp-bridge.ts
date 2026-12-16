import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  McpSdkServerConfigWithInstance,
  createSdkMcpServer,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import type { ToolRegistry } from "../tools.js";
import {
  attachToolRegistryToMcpServer,
  disposeMcpToolBridge,
} from "../mcp-tool-bridge.js";
import { APP_VERSION } from "../../version.js";

/**
 * In-process Claude Agent SDK tool bridge (Part C): exposes the Conflux
 * `ToolRegistry` to a managed Claude session through `createSdkMcpServer`,
 * so `enabled && expose_to_mcp` tools are callable without any external
 * stdio/HTTP MCP hop. Reuses the exact registry→McpServer mirroring logic the
 * standalone mesh server runs (`core/mcp-tool-bridge.ts`), which keeps
 * schemas, live-sync and `callerKind: "mcp"` invocations identical everywhere.
 */

export const CONFLUX_SDK_MCP_SERVER_NAME = "conflux_sdk_tools";

/**
 * Build the in-process SDK MCP server carrying the registry tools. `dispose`
 * detaches the live-sync listeners; call it when the owning session closes so
 * `ToolRegistry.onToolsChanged` subscriptions never leak.
 */
export async function createConfluxSdkMcpServer(
  registry: ToolRegistry,
  getThreadId: () => string,
  opts: { createServer?: typeof createSdkMcpServer } = {},
): Promise<{ config: McpSdkServerConfigWithInstance; dispose: () => void }> {
  const createServer =
    opts.createServer ?? (await import("@anthropic-ai/claude-agent-sdk")).createSdkMcpServer;
  const config = createServer({
    name: CONFLUX_SDK_MCP_SERVER_NAME,
    version: APP_VERSION,
    tools: [],
  });
  // The SDK types its instance against the ESM `McpServer` while our shared
  // bridge helpers type against the Node resolution of the same class; the two
  // declarations are structurally identical, so the cast is safe at runtime.
  const instance = config.instance as unknown as McpServer;
  attachToolRegistryToMcpServer(instance, registry, getThreadId);
  return { config, dispose: () => disposeMcpToolBridge(instance) };
}
