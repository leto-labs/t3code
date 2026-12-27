import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

export class HtmlRenderOwnerReadError extends Schema.TaggedError<HtmlRenderOwnerReadError>()(
  "HtmlRenderOwnerReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread's HTML pages could not be read.";
  }
}

const decodeOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Which thread published an HTML page. */
export class HtmlRenderOwners extends Context.Service<
  HtmlRenderOwners,
  {
    readonly record: (threadId: ThreadId, attachmentId: string) => Effect.Effect<void>;
    readonly owns: (
      threadId: ThreadId,
      attachmentId: string,
    ) => Effect.Effect<boolean, HtmlRenderOwnerReadError>;
  }
>()("t3/htmlRender/HtmlRenderOwners") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // An agent can show a page before the call that made it is stored with the thread.
  const published = new Map<string, ThreadId>();

  const record: HtmlRenderOwners["Service"]["record"] = Effect.fn("HtmlRenderOwners.record")(
    (threadId, attachmentId) => Effect.sync(() => void published.set(attachmentId, threadId)),
  );

  const owns: HtmlRenderOwners["Service"]["owns"] = Effect.fn("HtmlRenderOwners.owns")(
    function* (threadId, attachmentId) {
      const owner = published.get(attachmentId);
      if (owner !== undefined) return owner === threadId;
      // Rules out nearly every other thread's page without a read. It cannot settle the rest:
      // threads one agent created can share the part of their ids that an attachment id keeps.
      if (
        parseThreadSegmentFromAttachmentId(attachmentId) !== toSafeThreadAttachmentSegment(threadId)
      )
        return false;
      const calls = yield* sql<{ readonly toolName: string | null; readonly output: string }>`
        SELECT json_extract(payload_json, '$.toolName') AS toolName,
          payload_json -> '$.output' AS output
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND type = 'dynamic_tool' AND inline_work_output = 1
          AND instr(payload_json -> '$.output', ${attachmentId}) > 0
      `.pipe(NodeSqliteClient.readOnly);
      for (const { toolName, output } of calls) {
        const reference = htmlRenderFromToolItem({
          toolName,
          output: yield* decodeOutput(output),
        });
        if (reference?.attachmentId === attachmentId) return true;
      }
      return false;
    },
    Effect.mapError((cause) => new HtmlRenderOwnerReadError({ cause })),
  );

  return HtmlRenderOwners.of({ record, owns });
});

export const layer = Layer.effect(HtmlRenderOwners, make);
