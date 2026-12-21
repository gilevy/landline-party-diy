import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const matrixPath = resolve(process.cwd(), "../docs/refusal-matrix.md");
const testDir = resolve(process.cwd(), "test");

/** A cell is n/a only when it is exactly `n/a`, or `n/a.` plus the reason the matrix already uses. */
export function isNotApplicable(cell: string): boolean {
  const trimmed = cell.trim();
  return trimmed === "n/a" || trimmed.startsWith("n/a.");
}

function tableRows(markdown: string): string[][] {
  return markdown
    .split("\n")
    .filter((line) => line.startsWith("| ") && !line.includes("---") && !line.includes("Entry |"))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

function citationProblems(markdown: string, readLine: (file: string, lineNumber: number) => string | null): string[] {
  const problems: string[] = [];
  for (const [rowIndex, row] of tableRows(markdown).entries()) {
    if (row.length !== 15) {
      problems.push(`row ${rowIndex + 1} has ${row.length} cells`);
      continue;
    }
    for (const [column, cell] of row.slice(1).entries()) {
      const titled = [...cell.matchAll(/`([A-Za-z0-9._-]+\.(?:tsx|ts)):(\d+)` "([^"]+)"/g)];
      const bare = [...cell.matchAll(/`([A-Za-z0-9._-]+\.(?:tsx|ts)):(\d+)`(?! ")/g)];
      if (!isNotApplicable(cell) && titled.length === 0) {
        problems.push(`${row[0]} column ${column + 1} has no citation`);
      }
      for (const match of bare) {
        problems.push(`${match[1]}:${match[2]} has no title`);
      }
      for (const match of titled) {
        const file = match[1];
        const lineText = match[2];
        const title = match[3];
        if (!file || !lineText || title === undefined) continue;
        const lineNumber = Number(lineText);
        const line = readLine(file, lineNumber);
        if (line === null) {
          problems.push(`${file}:${lineNumber} does not exist`);
          continue;
        }
        if (!/^\s*(?:it|test)\(/.test(line)) {
          problems.push(`${file}:${lineNumber} is ${JSON.stringify(line.trim())}, not an it( or test( line`);
        }
        if (!line.includes(`("${title}"`) && !line.includes(`('${title}'`)) {
          problems.push(`${file}:${lineNumber} does not title ${JSON.stringify(title)}`);
        }
      }
    }
  }
  return problems;
}

function readRealLine(file: string, lineNumber: number): string | null {
  const path = resolve(testDir, file);
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8").split("\n")[lineNumber - 1] ?? "";
}

function fixtureRow(firstOutcome: string): string {
  return `| Phone | ${firstOutcome} | ${Array(13).fill("n/a").join(" | ")} |`;
}

describe("refusal matrix citations", () => {
  const markdown = readFileSync(matrixPath, "utf8");
  const rows = tableRows(markdown);

  it("keeps 19 rows, 266 cells, 103 applicable and 163 n/a", () => {
    const outcomes = rows.flatMap((row) => row.slice(1));
    const applicable = outcomes.filter((cell) => !isNotApplicable(cell));
    const missing = outcomes.filter((cell) => isNotApplicable(cell));
    expect(rows).toHaveLength(19);
    expect(outcomes).toHaveLength(266);
    expect(applicable).toHaveLength(103);
    expect(missing).toHaveLength(163);
    expect(markdown).toContain("266 cells: 19 rows by 14 outcomes. 103 apply. 163 are `n/a`.");
  });

  it("points every citation at an it( or test( line, and every applicable cell cites one", () => {
    expect(citationProblems(markdown, readRealLine)).toEqual([]);
  });

  it("rejects an applicable cell that only mentions n/a in its prose", () => {
    const markdown = fixtureRow("The owner still sees this. The word n/a here is not the marker.");
    const problems = citationProblems(markdown, () => "  it(\"unused\", () => {});");
    expect(problems.some((problem) => problem.includes("has no citation"))).toBe(true);
  });

  it("rejects a citation that has no title", () => {
    const markdown = fixtureRow("`sample.check.ts:1`");
    const problems = citationProblems(markdown, (file, lineNumber) =>
      file === "sample.check.ts" && lineNumber === 1 ? "  it(\"unused\", () => {});" : null,
    );
    expect(problems).toContain("sample.check.ts:1 has no title");
  });

  it("rejects a citation that does not land on it( or test(", () => {
    const markdown = fixtureRow("`sample.check.ts:2` \"unused\"");
    const problems = citationProblems(markdown, () => "const value = 1;");
    expect(problems.some((problem) => problem.includes("not an it( or test( line"))).toBe(true);
  });

  it("rejects a citation whose title is not on that line", () => {
    const markdown = fixtureRow("`sample.check.ts:2` \"other title\"");
    const problems = citationProblems(markdown, () => "  it(\"real title\", () => {});");
    expect(problems).toContain("sample.check.ts:2 does not title \"other title\"");
  });

  it("rejects a citation whose file is missing", () => {
    const markdown = fixtureRow("`missing.check.ts:2` \"real title\"");
    const problems = citationProblems(markdown, () => null);
    expect(problems).toContain("missing.check.ts:2 does not exist");
  });

  it("rejects a row that is short", () => {
    const markdown = "| Phone | n/a | n/a |";
    const problems = citationProblems(markdown, () => "  it(\"unused\", () => {});");
    expect(problems.some((problem) => problem.includes("has 3 cells"))).toBe(true);
  });
});
