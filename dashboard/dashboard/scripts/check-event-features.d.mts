export const EVENT_ONLY: readonly string[];
export const CALLS_ALWAYS: readonly string[];
export function eventFeatureProblems(source: string, mode: string): string[];
export function checkEventFeatures(distDir: string, mode: string): Promise<void>;
