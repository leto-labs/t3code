const MODEL_REFUSAL_CODES = new Set([
  "model_refusal",
  "refusal",
  "content_policy_violation",
  "content_filter",
]);

export function isModelRefusalFailure(
  failure: { readonly code?: string | null | undefined } | null | undefined,
): boolean {
  return failure?.code != null && MODEL_REFUSAL_CODES.has(failure.code);
}
