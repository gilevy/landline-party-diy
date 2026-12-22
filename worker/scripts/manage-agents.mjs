// Makes, lists, pauses and revokes personal agents on the owner's own Worker, and opens phones to them. Signs in as an
// operator, does one thing, and signs out. See docs/AGENT-MCP.md.
//
//   export WORKER_URL=https://yada-diy-test.<subdomain>.workers.dev OPERATOR_USERNAME=operator OPERATOR_PASSWORD=...
//   node scripts/manage-agents.mjs list
//   node scripts/manage-agents.mjs phone <kit_id> rings [--from 09:00] [--to 20:00] [--share]     (or: messages, off)
//   node scripts/manage-agents.mjs add "Robin's helper" --phones kit_a,kit_b [--can messages,ring,live] [--share] [--days 90]
//   AGENT_START_KEY=... node scripts/manage-agents.mjs start <agent_id> --url https://...     (or: --off)
//   node scripts/manage-agents.mjs show | pause | resume | renew | revoke <agent_id>
//
// `add` prints the agent's token once, and nothing can show it again: the Worker keeps only its hash. Anyone who has it
// can ring the phones it names, so treat it like a password. Set the operator's password from a password manager or an
// environment file, not by typing it into shell history. OPERATOR_ORIGIN defaults to WORKER_URL.
import { parseArgs } from "node:util";
import { agentRequest } from "./operator-client.mjs";

const USAGE = 'usage: node scripts/manage-agents.mjs list | phone <kit_id> <rings|messages|off> | add <name> --phones <kit_id,...> | start <agent_id> --url <https address> | show|pause|resume|renew|revoke <agent_id>\n';

const HINTS = {
  sign_in_refused: "check OPERATOR_USERNAME and OPERATOR_PASSWORD, and that OPERATOR_ORIGIN matches the Worker's",
  refused: "the Worker refused the session or origin: check OPERATOR_ORIGIN",
  not_found: "no such agent or phone, or this Worker is older and has no agent routes",
  not_migrated: "apply migrations 0022, 0023 and 0025 first",
  limit_reached: "revoke an agent first",
  invalid_agent: "a name of up to 40 characters, --can from messages,ring,live, and --days from 1 to 365",
  invalid_start: "an https address on a public host, and its key in AGENT_START_KEY",
  not_configured: "this Worker has no secret to encrypt the key with: see docs/SETUP.md",
  invalid_phone_setting: "rings, messages or off, with times as HH:MM",
};

function usage() {
  process.stderr.write(USAGE);
  process.exit(1);
}

function parsed() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { phones: { type: "string" }, can: { type: "string" }, share: { type: "boolean" }, days: { type: "string" }, from: { type: "string" }, to: { type: "string" }, url: { type: "string" }, off: { type: "boolean" } },
    });
  } catch {
    return usage();
  }
}

const { positionals, values } = parsed();
const [command, subject, access] = positionals;
const workerUrl = process.env.WORKER_URL ?? "";
const username = process.env.OPERATOR_USERNAME ?? "";
const password = process.env.OPERATOR_PASSWORD ?? "";
const origin = process.env.OPERATOR_ORIGIN || undefined;
if (!workerUrl || !username || !password) usage();

async function call(path, body) {
  const result = await agentRequest({ workerUrl, origin, username, password, path, body });
  if (result.ok) return result.body;
  const hint = HINTS[result.error];
  process.stderr.write(`failed: ${result.error}${hint ? ` (${hint})` : ""}\n`);
  process.exit(1);
}

const line = (...parts) => process.stdout.write(`${parts.join("\t")}\n`);
const agentLine = (agent) => line(agent.agentId, agent.name, agent.state, agent.scopes.join(","), agent.kitIds.join(","), `...${agent.tokenHint}`, `until ${agent.expiresAt.slice(0, 10)}`, agent.canStart ? "can be started" : "");
const phoneLine = (phone, zone) =>
  line(phone.kitId, phone.name, phone.access, ...(phone.access === "rings" ? [`${phone.from}-${phone.to}${zone ? ` ${zone}` : ""}`, `${phone.ringsPerHour}/hour ${phone.ringsPerDay}/day`] : []), phone.shareAnswers ? "shares answers" : "");

if (command === "list") {
  const { agents, phones, timeZone } = await call("");
  line("phones:");
  for (const phone of phones) phoneLine(phone, timeZone);
  line("agents:");
  for (const agent of agents) agentLine(agent);
} else if (command === "phone" && subject && access) {
  const { phone } = await call(`/phones/${encodeURIComponent(subject)}`, { access, from: values.from, to: values.to, shareAnswers: values.share === true });
  phoneLine(phone);
} else if (command === "add" && subject && values.phones) {
  const { agent, token } = await call("", {
    name: subject,
    kitIds: values.phones.split(","),
    scopes: (values.can ?? "messages,ring").split(","),
    shareAnswers: values.share === true,
    expiresInDays: values.days === undefined ? undefined : Number(values.days),
  });
  agentLine(agent);
  line(`token (shown once): ${token}`);
  line(`endpoint: ${new URL("/mcp", workerUrl).href}`);
} else if (command === "show" && subject) {
  const { agent, calls, liveCalls, messages } = await call(`/${encodeURIComponent(subject)}`);
  agentLine(agent);
  for (const item of calls) line("call", item.placed_at, item.phone, item.status, item.end_reason ?? "", item.reason, item.question || item.brief);
  for (const item of liveCalls) line("live call", item.startedAt, item.kitId, item.joinedAt ? "joined" : "did not join", item.endedAt ? `ended ${item.endedAt}` : "");
  for (const item of messages) line("message", item.createdAt, item.kitId, `to ${item.to}`, item.text);
} else if (command === "start" && subject && (values.url || values.off)) {
  // The key comes from the environment, so that it is not on a command line that others can list.
  agentLine((await call(`/${encodeURIComponent(subject)}/start`, values.off ? { url: null } : { url: values.url, key: process.env.AGENT_START_KEY })).agent);
} else if (command === "renew" && subject) {
  agentLine((await call(`/${encodeURIComponent(subject)}/renew`, { ...(values.days ? { expiresInDays: Number(values.days) } : {}) })).agent);
} else if (["pause", "resume", "revoke"].includes(command) && subject) {
  agentLine((await call(`/${encodeURIComponent(subject)}/${command}`, {})).agent);
} else usage();
