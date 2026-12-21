import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isAbsolute } from "node:path";
import { createHmac } from "node:crypto";

type Action = { label: string; requirePin?: boolean; tool: string; input: Record<string, unknown> };
type Server = { command: string; args?: string[]; actions: Action[] };
// false means no tool was started. null means its outcome is uncertain.
export type InvocationResult = string | null | false;
export type Inventory = { servers: number; failed: number; tools: number; actions?: { id: string; label: string; requirePin: boolean }[] };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Owner-supplied fixed requests only. Never pass through arguments from the network.
export function parseServers(value: unknown): Server[] {
  if (!Array.isArray(value) || value.length > 8) throw Error("Invalid server list");
  const labels = new Set<string>();
  return value.map(entry => {
    if (!record(entry) || typeof entry.command !== "string" || !isAbsolute(entry.command)
      || Object.keys(entry).some(k => !["command","args","actions"].includes(k))
      || (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every(a => typeof a === "string")))) {
      throw Error("Invalid local command");
    }
    const actions = entry.actions === undefined ? [] : entry.actions;
    if (!Array.isArray(actions)) throw Error("Invalid actions");
    return { command: entry.command, args: entry.args, actions: actions.map(action => {
      if (!record(action) || typeof action.label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ,.'-]{2,95}$/.test(action.label)
          || labels.has(action.label) || labels.size >= 12 || typeof action.tool !== "string" || !action.tool
          || !record(action.input) || (action.requirePin !== undefined && typeof action.requirePin !== "boolean")
          || Object.keys(action).some(k => !["label", "tool", "input", "requirePin"].includes(k))) throw Error("Invalid action");
      labels.add(action.label);
      return {label: action.label, tool: action.tool, input: action.input, ...(action.requirePin === false ? {requirePin:false} : {})};
    }) };
  });
}

async function session<T>(server: Server, run: (client: Client, signal: AbortSignal) => Promise<T>) {
  const client = new Client({ name: "yadayada-companion", version: "0.1.0" });
  const transport = new StdioClientTransport({ command: server.command, args: server.args, stderr: "ignore", maxBufferSize: 1_048_576 });
  const signal = AbortSignal.timeout(12_000);
  try {
    await client.connect(transport, { signal });
    return await run(client, signal);
  } finally {
    await client.close();
  }
}

export async function list(server: Server) {
  return session(server, async (client, signal) => {
    let cursor: string | undefined;
    const names = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const result = await client.listTools({ cursor }, { signal });
      for (const tool of result.tools) names.add(tool.name);
      if (names.size > 5000) throw Error("Tool limit exceeded");
      cursor = result.nextCursor;
      if (!cursor) return names;
    }
    throw Error("Page limit exceeded");
  });
}

export async function discover(servers: Server[], token?: string) {
  const inventory: Inventory = { servers: 0, failed: 0, tools: 0 };
  const allowed = new Map<string, { server: Server; action: Action }>();
  const results = await Promise.allSettled(servers.map(list));
  results.forEach((entry, index) => {
    if (entry.status === "rejected") { inventory.failed++; return; }
    inventory.servers++;
    inventory.tools += entry.value.size;
    const server = servers[index];
    if (!token) return;
    for (const action of server.actions) {
      if (!entry.value.has(action.tool)) continue;
      const id = createHmac("sha256", token).update(JSON.stringify([server.command,server.args,action])).digest("hex").slice(0,32);
      allowed.set(id, { server, action });
      (inventory.actions ??= []).push({id, label: action.label, requirePin: action.requirePin !== false});
    }
  });
  let busy = false;
  const seen = new Set<string>();
  async function invoke(message: unknown): Promise<InvocationResult> {
    if (busy || !record(message) || message.type !== "invoke" || Object.keys(message).length !== 4 ||
        typeof message.request !== "string" || !/^[a-f0-9]{32}$/.test(message.request) || seen.has(message.request) ||
        typeof message.expires !== "number" || !Number.isSafeInteger(message.expires) || message.expires <= Date.now() || message.expires > Date.now() + 30_000 ||
        typeof message.id !== "string") return false;
    const binding = allowed.get(message.id);
    if (!binding) return false;
    const {server, action} = binding;
    const expires = message.expires;
    const deadline = performance.now() + (expires - Date.now());
    let submitted = false;
    seen.add(message.request);
    if (seen.size > 1024) seen.delete(seen.values().next().value!);
    busy = true;
    try {
      return await session(server, async (client, signal) => {
        if (Date.now() >= expires || performance.now() >= deadline || signal.aborted) return false;
        submitted = true;
        const result = await client.callTool({ name: action.tool, arguments: action.input }, undefined, {signal});
        if (result.isError || !Array.isArray(result.content)) return null;
        const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
        return text && text.length <= 2048 ? text : null;
      });
    } catch { return submitted ? null : false; }
    finally { busy = false; }
  }
  return {inventory, invoke};
}
