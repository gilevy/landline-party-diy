const CONSOLE_METHODS = ["log", "debug", "info", "warn", "error"] as const;

/** Catches direct and bracket console calls without treating the hosted-product name as a wordmark leak. */
export function forbiddenSourceFindings(text: string): string[] {
  const findings: string[] = [];
  const hostedWordmark = ["Landline", "Party"].join(" ");
  if (text.includes(hostedWordmark)) findings.push(hostedWordmark);
  for (const method of CONSOLE_METHODS) {
    if (text.includes(`console.${method}`)) findings.push(`console.${method}`);
    if (text.includes(`console['${method}']`) || text.includes(`console["${method}"]`)) {
      findings.push(`console[${method}]`);
    }
  }
  return findings;
}

export function hostedSeparationCopyAllowed(text: string): boolean {
  const hostedWordmark = ["Landline", "Party"].join(" ");
  return text.includes("LandlineParty") && !text.includes(hostedWordmark);
}
