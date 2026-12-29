export const reviewVerdictInstruction =
  "Finish the review with t3_review_submit_pass or t3_review_submit_rework.";

export const reviewSecretEnvironmentPatterns = [
  "T3_BEADS_*",
  "T3_OPERATOR_*",
  "T3_FLEET_*",
  "BWS_*",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;

export const fullAccessReviewSecretEnvironmentPatterns = [
  ...reviewSecretEnvironmentPatterns,
  "AWS_*",
] as const;

export function isReviewSecretEnvironmentKey(key: string, fullAccess: boolean): boolean {
  const name = key.toUpperCase();
  const patterns = fullAccess
    ? fullAccessReviewSecretEnvironmentPatterns
    : reviewSecretEnvironmentPatterns;
  return patterns.some((pattern) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
  );
}
