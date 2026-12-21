import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migration1 from "../backend/migrations/0001_proposed_config.sql?raw";
import migration2 from "../backend/migrations/0002_agent_path.sql?raw";
import migration3 from "../backend/migrations/0003_review_fixes.sql?raw";
import migration4 from "../backend/migrations/0004_operator_binding.sql?raw";
import migration5 from "../backend/migrations/0005_operational_retention.sql?raw";

async function applySql(sql: string): Promise<void> {
  const text = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  for (const statement of text.split(";")) {
    const trimmed = statement.trim();
    if (!trimmed) continue;
    await env.CONFIG_DB.prepare(trimmed).run();
  }
}

beforeAll(async () => {
  await applySql(migration1);
  await applySql(migration2);
  await applySql(migration3);
  await applySql(migration4);
  await applySql(migration5);
});

describe("storage isolation file B", () => {
  it("does not see a kit marker left by another file", async () => {
    const existing = await env.CONFIG_DB.prepare("SELECT kit_id FROM kit WHERE kit_id = ?").bind("kit_leak_marker").first();
    expect(existing).toBeNull();
    await env.CONFIG_DB.prepare(
      "INSERT INTO kit (kit_id, display_name, group_id, ai_opt_in) VALUES ('kit_leak_marker', 'Leak', 'group_front_room', 0)",
    ).run();
  });
});
