import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type { DecisionResult } from "../../apps/server/src/voice/LiveVoiceDecisions.ts";
import { cases } from "./cases.ts";
import { grade } from "./run.ts";

it("requires both the intended route and the handoff note", () => {
  const mixed = cases.find(({ id }) => id === "zoom-and-work")!;
  const partial = cases.find(({ id }) => id === "partial")!;
  const details: DecisionResult["details"] = {
    decisionsEnabled: true,
    decisionsStatus: "ok",
    decisionsLatencyMs: 1,
    selectedAction: "zoom_in",
    actionConfidence: 1,
    needsAgentProbability: 1,
    skipReason: null,
  };
  const zoom = {
    kind: "stage",
    action: "zoom_in",
    isEarly: true,
    apply: Effect.undefined,
    needsAgent: true,
    confirmation: "Larger.",
    summary: "Zoomed to 125%.",
  } as const;
  expect(grade(mixed, { details, decision: zoom }).passed).toBe(true);
  expect(grade(mixed, { details, decision: { ...zoom, summary: "" } }).passed).toBe(false);
  expect(grade(mixed, { details, decision: { ...zoom, needsAgent: false } }).passed).toBe(false);
  expect(grade(partial, { details, decision: zoom }).passed).toBe(false);
  expect(grade(partial, { details, decision: null }).passed).toBe(true);
  expect(
    grade(partial, { details: { ...details, decisionsStatus: "timeout" }, decision: null }).passed,
  ).toBe(false);
});
