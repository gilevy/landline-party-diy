import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export interface ImportEdge {
  specifier: string;
  kind: "static" | "side-effect" | "dynamic" | "export-from";
}

export interface ImportViolation {
  from: string;
  specifier: string;
  resolved: string | null;
  reason: string;
}

/**
 * Module specifiers come from TypeScript's own preprocessor, which skips comments
 * and does not let one import statement consume the next.
 * Non-literal specifiers (`import(prefix + name)`) are not reported. That limit is intentional.
 */
export function importEdges(source: string): ImportEdge[] {
  const info = ts.preProcessFile(source, true, true);
  return info.importedFiles.map((file) => ({
    specifier: file.fileName,
    kind: kindAt(source, file.pos),
  }));
}

function kindAt(source: string, specifierPos: number): ImportEdge["kind"] {
  const before = source
    .slice(0, specifierPos)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  if (/import\s*\(\s*$/.test(before)) return "dynamic";
  const statement = before.slice(before.lastIndexOf(";") + 1).trim();
  if (statement.startsWith("export")) return "export-from";
  if (/^import\s*$/.test(statement)) return "side-effect";
  return "static";
}

export function resolveSpecifier(fromFile: string, specifier: string, sourceRoot: string): string | null {
  if (specifier.startsWith("@/")) {
    return resolveFile(path.join(sourceRoot, specifier.slice(2)));
  }
  if (specifier.startsWith(".")) {
    return resolveFile(path.resolve(path.dirname(fromFile), specifier));
  }
  return null;
}

function resolveFile(base: string): string | null {
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

export function reachableFrom(entry: string, sourceRoot: string): string[] {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop();
    if (!file || seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    for (const edge of importEdges(readFileSync(file, "utf8"))) {
      const resolved = resolveSpecifier(file, edge.specifier, sourceRoot);
      if (resolved) stack.push(resolved);
    }
  }
  return [...seen];
}

export function sourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry)) files.push(full);
    }
  };
  walk(root);
  return files;
}

export function forbiddenImport(resolved: string | null, specifier: string): string | null {
  const text = `${resolved ?? ""} ${specifier}`;
  if (text.includes(`${path.sep}preview${path.sep}`) || specifier.includes("/preview/")) return "preview module";
  if (text.includes(`${path.sep}fixtures${path.sep}`) || specifier.includes("/fixtures/")) return "fixture file";
  if (specifier.includes("sample-adapter")) return "sample adapter";
  return null;
}

export function importViolations(files: string[], sourceRoot: string): ImportViolation[] {
  const violations: ImportViolation[] = [];
  for (const file of files) {
    for (const edge of importEdges(readFileSync(file, "utf8"))) {
      const resolved = resolveSpecifier(file, edge.specifier, sourceRoot);
      const reason = forbiddenImport(resolved, edge.specifier);
      if (reason) violations.push({ from: file, specifier: edge.specifier, resolved, reason });
    }
  }
  return violations;
}
