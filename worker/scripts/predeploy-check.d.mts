export function parseJsonc(text: string): unknown;
export function deployProblems(
  config: Record<string, unknown>,
  built: { assetsIndexExists: boolean; assetsHeadersExist: boolean },
): string[];
