/**
 * Provider-neutral planning contract. A provider runs one bounded, read-only
 * planning invocation and returns the structured output it produced. It never
 * writes to the repository, runs shell commands or records approvals.
 */
export type PlanningRequest = {
  /** Absolute path of the target repository checkout the planner may read. */
  cwd: string;
  prompt: string;
  /** JSON Schema the provider must enforce on its structured output. */
  outputSchema: object;
  signal?: AbortSignal;
};

export type PlanningResult = {
  /** Structured output, still untrusted: callers must validate it. */
  output: unknown;
  provider: string;
};

export interface PlanningProvider {
  readonly name: string;
  plan(request: PlanningRequest): Promise<PlanningResult>;
}

export type PlanningLimits = {
  timeoutMs: number;
  maxOutputBytes: number;
};

export const defaultPlanningLimits: PlanningLimits = {
  timeoutMs: 120_000,
  maxOutputBytes: 1024 * 1024,
};

export type PlanningFailureCode =
  | "AUTHENTICATION_FAILED"
  | "USAGE_EXHAUSTED"
  | "MALFORMED_RESPONSE"
  | "NONZERO_EXIT"
  | "TIMEOUT"
  | "OUTPUT_LIMIT"
  | "CANCELLED"
  | "UNAVAILABLE";

/** A classified provider failure. Messages never include raw provider output. */
export class PlanningProviderError extends Error {
  constructor(
    readonly code: PlanningFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "PlanningProviderError";
  }
}
