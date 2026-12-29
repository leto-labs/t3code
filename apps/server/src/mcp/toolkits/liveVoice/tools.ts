import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  LiveVoicePresentInput,
  LiveVoicePresentResult,
  LiveVoiceRefreshContextResult,
  LiveVoiceSwitchThreadInput,
  LiveVoiceSwitchThreadResult,
} from "@t3tools/contracts/liveVoice";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as LiveVoiceService from "../../../voice/LiveVoiceService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LiveVoiceService.LiveVoiceService,
  ],
};

// These change only what the user's call is about, not a workspace, so read-only sandboxes and
// plan mode may use them. What the user says next runs with the other thread's own permissions.
const SwitchThreadTool = Tool.make("t3_live_voice_switch_thread", {
  ...shared,
  description:
    "Move the live call to another thread in any project. Give `threadId` or `query`. On `unsure`, confirm the one candidate. On `ambiguous`, ask which candidate. Work stays on its original thread.",
  parameters: Schema.Struct({
    threadId: Schema.optional(ThreadId),
    query: LiveVoiceSwitchThreadInput.fields.query.pipe(
      Schema.annotateEncoded({
        description: 'The thread or project as the user named it, or "the previous thread".',
      }),
    ),
  }),
  success: LiveVoiceSwitchThreadResult,
})
  .annotate(Tool.Title, "Switch the voice call's thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const RefreshContextTool = Tool.make("t3_live_voice_refresh_context", {
  ...shared,
  description:
    "Tell the user's live voice call anew what its thread and Stage are about, when they ask to refresh its context.",
  success: Schema.Struct({
    ...LiveVoiceRefreshContextResult.fields,
    note: Schema.optionalKey(Schema.String),
  }),
})
  .annotate(Tool.Title, "Refresh the voice call's context")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PresentTool = Tool.make("t3_live_voice_present", {
  ...shared,
  description:
    "Explain several visual beats on the user's live voice call: each step changes the Stage, then `say` is spoken aloud, and the next waits until that was heard. Returns while the call speaks, so end your turn without a summary. The user can interrupt. `resume: true`, without steps, plays what is left. Without a call, the steps wait for one.",
  parameters: Schema.Struct({
    steps: LiveVoicePresentInput.fields.steps.pipe(
      Schema.annotateEncoded({
        description:
          "In order. `say`: one to three spoken sentences, up to 500 bytes. `stage`: as in t3_stage_show, t3_stage_layout and t3_stage_close (no `pane` closes all).",
      }),
    ),
    mode: LiveVoicePresentInput.fields.mode.pipe(
      Schema.annotateEncoded({
        description: 'Default "replace". "append" adds to the steps still to be said.',
      }),
    ),
    resume: LiveVoicePresentInput.fields.resume,
  }),
  success: LiveVoicePresentResult,
})
  .annotate(Tool.Title, "Present on the voice call")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const LiveVoiceToolkit = Toolkit.make(SwitchThreadTool, RefreshContextTool, PresentTool);
