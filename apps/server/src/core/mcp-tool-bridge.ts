import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolRegistry } from "./tools.js";
import { logger } from "../log.js";

/**
 * Registry → McpServer mirroring shared by the standalone mesh server
 * (`mcp/server.ts`) and the Claude SDK in-process bridge
 * (`managed-claude/sdk-mcp-bridge.ts`). Living in core keeps both MCP-facing
 * layers on one schema/sync/policy implementation.
 */

/** Per-server teardown callbacks (subscription + registered tool handles). */
const mcpToolBridges = new WeakMap<McpServer, () => void>();

/** Detach one server's dynamic tool exposure (idempotent). */
export function disposeMcpToolBridge(server: McpServer): void {
  const dispose = mcpToolBridges.get(server);
  if (!dispose) return;
  mcpToolBridges.delete(server);
  try {
    dispose();
  } catch (err) {
    logger.warn({ err }, "mcp tool bridge dispose failed");
  }
}

/** Translate one JSON Schema property into an equivalent zod type for MCP. */
function jsonSchemaPropToZod(prop: Record<string, unknown>): z.ZodType {
  if (
    Array.isArray(prop.enum) &&
    prop.enum.length > 0 &&
    prop.enum.every((v) => typeof v === "string")
  ) {
    return z.enum(prop.enum as [string, ...string[]]);
  }
  switch (prop.type) {
    case "string": {
      let schema = z.string();
      if (typeof prop.minLength === "number") schema = schema.min(prop.minLength);
      if (typeof prop.maxLength === "number") schema = schema.max(prop.maxLength);
      return schema;
    }
    case "integer":
    case "number": {
      let schema = prop.type === "integer" ? z.number().int() : z.number();
      if (typeof prop.minimum === "number") schema = schema.min(prop.minimum);
      if (typeof prop.maximum === "number") schema = schema.max(prop.maximum);
      return schema;
    }
    case "boolean":
      return z.boolean();
    case "array":
      return z.array(z.unknown());
    case "object":
      return z.record(z.string(), z.unknown());
    default:
      // Unknown/untyped properties stay permissive: the gateway's own JSON
      // Schema validator rejects bad input before the handler ever runs.
      return z.unknown();
  }
}

/** Build the MCP parameters shape from a tool descriptor's JSON Schema. */
function jsonSchemaToZodShape(schema: Record<string, unknown>): Record<string, z.ZodType> {
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return {};
  const props = rawProps as Record<string, unknown>;
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  const shape: Record<string, z.ZodType> = {};
  for (const [key, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== "object" || Array.isArray(rawProp)) continue;
    const base = jsonSchemaPropToZod(rawProp as Record<string, unknown>);
    shape[key] = required.has(key) ? base : base.optional();
  }
  return shape;
}

/**
 * Mirror every `enabled && expose_to_mcp` registry tool onto this MCP server
 * under the `conflux_tool__` namespace and keep the mirror in sync (register /
 * update / remove + `sendToolListChanged`) whenever tools or policies change.
 * MCP invocations execute through `ToolRegistry.invoke()` with
 * `callerKind: "mcp"` and the calling peer's thread id.
 */
export function attachToolRegistryToMcpServer(
  server: McpServer,
  registry: ToolRegistry,
  currentThreadId: () => string,
): void {
  const handles = new Map<string, RegisteredTool>();

  const sync = () => {
    const exposed = registry.listTools().filter((t) => t.enabled && t.expose_to_mcp);
    const exposedNames = new Set(exposed.map((t) => t.name));

    for (const [name, handle] of handles) {
      if (exposedNames.has(name)) continue;
      handles.delete(name);
      try {
        handle.remove();
      } catch (err) {
        logger.warn({ err, tool: name }, "failed to remove mcp tool handle");
      }
    }

    for (const descriptor of exposed) {
      const existing = handles.get(descriptor.name);
      if (existing) {
        try {
          existing.update({
            title: descriptor.title,
            description: descriptor.description,
            paramsSchema: jsonSchemaToZodShape(descriptor.input_schema),
          });
        } catch (err) {
          logger.warn({ err, tool: descriptor.name }, "failed to update mcp tool handle");
        }
        continue;
      }
      try {
        const handle = server.registerTool(
          descriptor.mcp_name,
          {
            title: descriptor.title,
            description: descriptor.description,
            inputSchema: jsonSchemaToZodShape(descriptor.input_schema),
          },
          async (args) => {
            try {
              const result = await registry.invoke(
                descriptor.name,
                (args ?? {}) as Record<string, unknown>,
                { callerKind: "mcp", threadId: currentThreadId() },
              );
              return {
                content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
              };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              return {
                content: [{ type: "text" as const, text: `Error: ${msg}` }],
                isError: true,
              };
            }
          },
        );
        handles.set(descriptor.name, handle);
      } catch (err) {
        logger.warn({ err, tool: descriptor.name }, "failed to expose tool over mcp");
      }
    }
  };

  const unsubscribe = registry.onToolsChanged(sync);
  sync();
  mcpToolBridges.set(server, () => {
    unsubscribe();
    for (const handle of handles.values()) {
      try {
        handle.remove();
      } catch {
        // server already closed
      }
    }
    handles.clear();
  });
}
