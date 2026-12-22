type ClientError = { ok: false; error: string };
type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;
export function workerOrigin(rawUrl: string): { ok: true; origin: string } | ClientError;
export function createOperator(input: {
  workerUrl: string;
  origin?: string;
  token: string;
  username: string;
  password: string;
  fetchImpl?: FetchImpl;
}): Promise<{ ok: true } | ClientError>;
export const EARLIER_CONNECTION_WARNING: string;
export function kitSetupCode(input: {
  workerUrl: string;
  credentialGeneration: number;
  token: string;
}): { ok: true; setupCode: string } | ClientError;
export function mintKitCredential(input: {
  workerUrl: string;
  origin?: string;
  username: string;
  password: string;
  kitId: string;
  fetchImpl?: FetchImpl;
}): Promise<{ ok: true; workerUrl: string; kitId: string; credentialGeneration: number; token: string; earlierConnectionEnded: boolean } | ClientError>;
export const OPERATOR_PASSWORD_LENGTH: { min: number; max: number };
/** Safe operator metadata only. The Worker never sends a password, hash, salt, or token. */
export type OperatorRow = { operatorId: string; username: string; createdAt: string | null; self: boolean };
type SignedInInput = { workerUrl: string; origin?: string; username: string; password: string; fetchImpl?: FetchImpl };
export function listOperators(input: SignedInInput): Promise<{ ok: true; operators: OperatorRow[] } | ClientError>;
export function addOperator(input: SignedInInput & { newUsername: string; newPassword: string }): Promise<{ ok: true; operator: OperatorRow } | ClientError>;
export function removeOperator(input: SignedInInput & { targetUsername: string }): Promise<{ ok: true; username: string } | ClientError>;
export function agentRequest(input: SignedInInput & { path: string; body?: unknown }): Promise<{ ok: true; body: Record<string, unknown> } | ClientError>;
