import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line);
  if (method === "notifications/initialized") continue;
  if (!["initialize", "tools/list"].includes(method)) process.exit(1);
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    : { tools: [{ name: params?.cursor ? "second" : "first", inputSchema: { type: "object" } }],
        nextCursor: params?.cursor ? undefined : "next" };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
