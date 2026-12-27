import type { StageSnapshot, StageSyncInput, StageThreadInput } from "@t3tools/contracts/stage";
import { matchesStageArrangement, type StageChange } from "./stage.ts";

const SYNC_DELAY_MS = 90;

function selectionOnly(change: StageChange): StageChange {
  return change.selection === undefined ? {} : { selection: change.selection };
}

export function createStageSyncManager(
  thread: StageThreadInput,
  sync: (input: StageSyncInput) => Promise<StageSnapshot | null>,
  read: () => Promise<StageSnapshot>,
) {
  let authority: StageSnapshot | null = null;
  let visible: StageSnapshot | null = null;
  let attempt: StageThreadInput | undefined;
  let queued: StageChange = {};
  let unconfirmed: StageChange = {};
  let sending: { readonly change: StageChange; readonly base: StageSnapshot } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const listeners = new Set<() => void>();

  const publish = () => {
    if (disposed || authority === null) return;
    const pending = sending?.base === authority ? sending.change : {};
    visible = { ...authority, ...unconfirmed, ...pending, ...queued };
    for (const listener of listeners) listener();
  };

  const flush = async () => {
    timer = undefined;
    if (sending !== undefined || authority === null || !Object.keys(queued).length) return;
    const request = { change: queued, base: authority };
    const startedOn = attempt;
    queued = {};
    sending = request;
    let response: StageSnapshot | null = null;
    try {
      response = await sync({
        ...thread,
        ...request.change,
        baseRevision: request.base.revision,
      });
    } catch {
      if (!disposed && startedOn === attempt) response = await read().catch(() => null);
    }
    if (sending !== request) return;
    sending = undefined;
    if (authority === null || startedOn !== attempt) return;
    if (response === null) {
      // The next subscription value settles changes whose answer was lost.
      if (authority === request.base) unconfirmed = { ...unconfirmed, ...request.change };
    } else if (response.revision >= authority.revision) {
      if (
        authority === request.base &&
        !matchesStageArrangement(response, { ...request.base, ...request.change })
      ) {
        queued = selectionOnly(queued);
      }
      authority = response;
      unconfirmed = {};
    }
    publish();
    if (Object.keys(queued).length > 0 && timer === undefined) {
      if (disposed) void flush();
      else schedule();
    }
  };

  const schedule = () => {
    clearTimeout(timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- owned by the mounted client subscription, which clears it on release
    timer = setTimeout(() => void flush(), SYNC_DELAY_MS);
  };

  return {
    receive(subscription: StageThreadInput, snapshot: StageSnapshot) {
      if (disposed) return;
      if (subscription !== attempt) {
        attempt = subscription;
        clearTimeout(timer);
        timer = undefined;
        queued = {};
        sending = undefined;
      } else {
        if (authority !== null && snapshot.revision <= authority.revision) return;
        // Only edits made on our own acknowledged arrangement can follow it to a new revision.
        if (!sending || !matchesStageArrangement(snapshot, { ...sending.base, ...sending.change }))
          queued = selectionOnly(queued);
      }
      authority = snapshot;
      unconfirmed = {};
      publish();
    },
    update(change: StageChange) {
      if (disposed || authority === null || !Object.keys(change).length) return;
      queued = { ...queued, ...change };
      schedule();
      publish();
    },
    getSnapshot: () => visible,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      timer = undefined;
      listeners.clear();
      void flush();
    },
  };
}
