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

export const CONFLUX_SDK_MCP_SERVER_NAME = "conflux_sdk_tools";

// Build the in-process SDK MCP server carrying the registry tools. `dispose`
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
  const instance = config.instance as unknown as McpServer;
  attachToolRegistryToMcpServer(instance, registry, getThreadId);
  return { config, dispose: () => disposeMcpToolBridge(instance) };
}
