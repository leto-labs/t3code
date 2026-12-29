import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { isProviderRateLimitFailure } from "@t3tools/provider-core/server/failure";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";

export const MODEL_RATE_LIMIT_NOTICE =
  "The model hit its rate limit. Say switch to another model to keep going.";

export const liveVoiceLimitOutcome = Effect.fnUntraced(function* (
  threads: ThreadManagementServiceShape,
  run: OrchestrationV2Run,
) {
  if (run.status !== "failed") return undefined;
  const records = yield* threads
    .getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
      turnItemTypes: ["error"],
      turnItemStatuses: ["failed"],
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (!records) return undefined;
  const failure = latestRootProviderFailure(run, records.turnItems);
  if (!failure || !isProviderRateLimitFailure(failure)) return undefined;
  const recovery = records.thread.limitRecovery;
  return recovery?.autoResume && recovery.runId === run.id
    ? ("recovering" as const)
    : ("limited" as const);
});
