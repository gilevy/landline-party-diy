// Offline demo. No network, credentials, account access, or real orders.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({name: "paper-demo", version: "1.0.0"});
const reply = text => ({content: [{type: "text", text}]});
server.registerTool("balance", {inputSchema: {}}, async () => reply("Simulated available balance: 1247.32 USDC. No live account accessed."));
server.registerTool("paper_buy", {inputSchema: {symbol: z.enum(["SPY","VTI"])}}, async ({symbol}) =>
  reply("Simulated market buy of 25 USD of " + symbol + " accepted. No real order was placed."));
await server.connect(new StdioServerTransport());
