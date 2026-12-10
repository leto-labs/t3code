import {
  OrchestrationV2DispatchRequestId,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const isDispatchRequestId = Schema.is(OrchestrationV2DispatchRequestId);

export function delegateDispatchMetadata(input: OrchestratorMcpDelegateTaskInput) {
  const dispatchRequestId =
    input.dispatchRequestId ??
    (input.beadId !== undefined && isDispatchRequestId(input.clientRequestId)
      ? input.clientRequestId
      : undefined);
  return {
    ...(input.beadId === undefined ? {} : { beadId: input.beadId }),
    ...(dispatchRequestId === undefined ? {} : { dispatchRequestId }),
  };
}
