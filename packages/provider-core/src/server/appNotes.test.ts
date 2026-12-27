import { assert, it } from "@effect/vitest";

import { AppNoteLedger, withAppNotes } from "./appNotes.ts";

const note = (text: string) => [{ key: "stage", text }];

it("sends a note again until a turn that carried it completes, and after the history is cut", () => {
  const ledger = new AppNoteLedger();
  assert.deepEqual(ledger.begin("a", note("one")), note("one"));
  // The running turn carries it already, and a start that is tried again still has to.
  assert.deepEqual(ledger.steer(note("one")), []);
  assert.deepEqual(ledger.begin("a", note("one")), note("one"));
  ledger.settle(false);
  assert.deepEqual(ledger.begin("a", note("one")), note("one"));
  ledger.settle(true);
  assert.deepEqual(ledger.begin("a", note("one")), []);
  // A provider can drop a steer unread, so what it carried does not count.
  assert.deepEqual(ledger.steer(note("two")), note("two"));
  ledger.settle(true);
  assert.deepEqual(ledger.begin("a", note("two")), note("two"));
  // A compaction in the middle of a turn also cuts what that turn's prompt carried.
  ledger.forget();
  ledger.settle(true);
  assert.deepEqual(ledger.begin("a", note("two")), note("two"));
  ledger.settle(true);
  assert.deepEqual(ledger.begin("b", note("two")), note("two"));
  assert.deepEqual(ledger.begin("b", undefined), []);
});

it("sends a note again once another has followed it, however that one was sent", () => {
  const afterA = () => {
    const ledger = new AppNoteLedger();
    ledger.begin("a", note("A"));
    ledger.settle(true);
    return ledger;
  };
  const byPrompt = afterA();
  assert.deepEqual(byPrompt.begin("a", note("B")), note("B"));
  byPrompt.settle(true);
  assert.deepEqual(byPrompt.begin("a", note("A")), note("A"));

  // The agent may have read B before the turn was stopped.
  const byStoppedPrompt = afterA();
  byStoppedPrompt.begin("a", note("B"));
  byStoppedPrompt.settle(false);
  assert.deepEqual(byStoppedPrompt.begin("a", note("A")), note("A"));

  const bySteer = afterA();
  assert.deepEqual(bySteer.begin("a", note("A")), []);
  assert.deepEqual(bySteer.steer(note("B")), note("B"));
  assert.deepEqual(bySteer.steer(note("A")), note("A"));
  bySteer.settle(true);
  assert.deepEqual(bySteer.begin("a", note("A")), note("A"));
  // Nothing followed that one, and other kinds of notes do not count.
  bySteer.settle(true);
  assert.deepEqual(bySteer.begin("a", [...note("A"), { key: "app", text: "B" }]), [
    { key: "app", text: "B" },
  ]);
});

it("puts notes ahead of the user's words, and nothing where there are none", () => {
  assert.equal(
    withAppNotes([{ key: "stage", text: "Pane 1", updatedAt: "now" }], "Fix it"),
    '<external_stage updated_at="now">Pane 1</external_stage>\n\nFix it',
  );
  assert.equal(withAppNotes([], "Fix it"), "Fix it");
});
