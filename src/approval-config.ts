import { readFileSync } from "node:fs";
import { FileSipAttestationStore } from "./file-sip-attestation-store.ts";
import type { FoundryConfig } from "./foundry-config.ts";
import type { ApprovalVerification } from "./planning-run.ts";
import { createSignedSipApprovalGateway } from "./signed-sip-approval-gateway.ts";
import type { SipAttestationTrustPolicy } from "./signed-sip-attestation.ts";
import { createTrustedGitHubGet } from "./trusted-github-http.ts";
import type { AuthenticatedGitHubGet } from "./github-readonly-gateway.ts";

/**
 * Wire the existing signed SIP approval evidence boundary from configuration.
 * Returns undefined (approval stays pending) unless every trusted input is
 * present: approval policy, retained attestation store, trusted public keys
 * and an authenticated GitHub token. There is no simulated fallback.
 */
export function configureApprovalVerification(
  config: FoundryConfig,
  githubToken: string | undefined,
  /** Test seam: an authenticated transport. Defaults to the trusted HTTPS reader. */
  transport?: AuthenticatedGitHubGet,
): ApprovalVerification | undefined {
  const approval = config.approval;
  if (!approval || !githubToken) return undefined;
  let trust: SipAttestationTrustPolicy;
  try {
    trust = JSON.parse(
      readFileSync(approval.trusted_keys_file, "utf8"),
    ) as SipAttestationTrustPolicy;
  } catch {
    throw new Error("Cannot read the trusted approval keys file");
  }
  if (
    !trust ||
    typeof trust.trusted_keys !== "object" ||
    Array.isArray(trust.trusted_keys) ||
    Object.keys(trust.trusted_keys).length === 0
  ) {
    throw new Error("Trusted approval keys file lists no keys");
  }
  const get = transport ?? createTrustedGitHubGet(githubToken);
  const store = new FileSipAttestationStore(approval.attestation_dir);
  return {
    policyFor: (run) => ({
      repository: run.repository,
      issue_number: run.issue_number,
      allowed_human_ids: approval.allowed_human_ids,
    }),
    gatewayFor: (sipPath, revision, gitSha) =>
      createSignedSipApprovalGateway(get, sipPath, revision, store, trust, {
        [gitSha]: revision,
      }),
  };
}
