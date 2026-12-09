/**
 * The MCP Server wiring, shared by every transport: stdio (src/index.ts), the
 * headless daemon (src/daemon.ts), and the Electron cockpit (cockpit/main.ts).
 * All of them expose the same TOOLS + handleTool over their respective transport;
 * this keeps that one definition in one place.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { handleTool, TOOLS } from "./toolLayer.ts";
import { VERSION } from "./version.ts";

/** Wraps each tool call, e.g. the cockpit routing a session's calls to its own pane. */
export type ToolAround = (
  tool: string,
  args: Record<string, unknown>,
  call: () => Promise<CallToolResult>,
) => Promise<CallToolResult>;

/** Build an MCP Server bound to the shared tool layer (errors returned as isError results). */
export function buildMcpServer(name = "devloop-mcp", version = VERSION, around?: ToolAround): Server {
  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name: tool, arguments: args = {} } = req.params;
    try {
      const a = args as Record<string, unknown>;
      return await (around ? around(tool, a, () => handleTool(tool, a)) : handleTool(tool, a));
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `${tool} failed: ${err instanceof Error ? err.message : String(err)}` }],
      };
    }
  });
  return server;
}
