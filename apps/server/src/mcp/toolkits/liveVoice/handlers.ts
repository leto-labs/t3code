import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceRpcError } from "@t3tools/contracts/liveVoice";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as StageService from "../../../stage/StageService.ts";
import * as LiveVoiceService from "../../../voice/LiveVoiceService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { LiveVoiceToolkit } from "./tools.ts";

/** Runs on the call that asked for the calling turn. */
const onCall = Effect.fn("LiveVoiceToolkit.onCall")(
  function* <A, R>(
    tool: string,
    run: (
      voice: LiveVoiceService.LiveVoiceServiceShape,
      threadId: ThreadId,
    ) => Effect.Effect<A, LiveVoiceRpcError, R>,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const { thread } = yield* McpInvocationContext.requireThreadScope(scope, tool);
    return yield* run(yield* LiveVoiceService.LiveVoiceService, thread.threadId);
  },
  Effect.catchTags({
    LiveVoiceRpcError: ({ message }) =>
      Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message })),
  }),
);

export const layer = McpToolAccess.toLayer(LiveVoiceToolkit, {
  t3_live_voice_switch_thread: McpToolAccess.actsAsCaller(({ threadId: toThreadId }, runId) =>
    onCall("t3_live_voice_switch_thread", (voice, threadId) =>
      voice.switchThread({ threadId, runId, toThreadId }),
    ),
  ),
  t3_live_voice_refresh_context: McpToolAccess.actsAsCaller((_input, runId) =>
    onCall("t3_live_voice_refresh_context", (voice, threadId) =>
      voice.refreshContext({ threadId, runId }),
    ),
  ),
  t3_live_voice_present: McpToolAccess.actsAsCaller((input, runId) =>
    onCall("t3_live_voice_present", (voice, threadId) =>
      Effect.gen(function* () {
        const result = yield* voice.present({ ...input, threadId, runId });
        const stage = yield* StageService.StageService;
        return { ...result, ...(yield* stage.previewHighlights(threadId, input)) };
      }),
    ),
  ),
});
