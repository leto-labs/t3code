import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  LiveVoiceClientCrash,
  type LiveVoiceReportTimingResult,
} from "@t3tools/contracts/liveVoice";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Preferences } from "../../persistence/mobile-preferences";
import type { StartupCrashRecord } from "../diagnostics/crash-log-model";

const decodeCrash = Schema.decodeUnknownOption(Schema.fromJsonString(LiveVoiceClientCrash));

export const parseNativeCrash = (json: string | null | undefined): LiveVoiceClientCrash | null =>
  Option.getOrNull(decodeCrash(json));

export function nativeCrashRecord(crash: LiveVoiceClientCrash): StartupCrashRecord {
  const description = [crash.exceptionClass, crash.causeClass].filter(Boolean).join(": ");
  return {
    timestamp: Date.parse(crash.occurredAt),
    description,
    frames: crash.frames,
    detail: [
      `${crash.source} · ${crash.deviceModel} · Android SDK ${crash.androidSdk}`,
      description,
      ...crash.frames.map((frame) => `    at ${frame}`),
    ].join("\n"),
  };
}

/**
 * Offers the crash record to the connected environments until one confirms that it logged it, and
 * returns whether there is nothing left to offer. Each is asked once per launch, so one that refuses
 * is not asked again on every reconnect. Before each, the user may have cleared the record or
 * turned crash reports off.
 */
export function createNativeCrashReport(input: {
  readonly readCrash: () => LiveVoiceClientCrash | null;
  readonly loadPreferences: () => Promise<
    Pick<Preferences, "crashReportsEnabled" | "reportedCrashId">
  >;
  readonly send: (
    environmentId: EnvironmentId,
    crash: LiveVoiceClientCrash,
  ) => Promise<LiveVoiceReportTimingResult | undefined>;
  readonly markReported: (crashId: string) => Promise<void>;
}): (environmentIds: ReadonlyArray<EnvironmentId>) => Promise<boolean> {
  const asked = new Set<EnvironmentId>();
  let offered = Promise.resolve(false);

  const offer = async (environmentIds: ReadonlyArray<EnvironmentId>) => {
    try {
      for (const environmentId of environmentIds) {
        if (asked.has(environmentId)) continue;
        const preferences = await input.loadPreferences();
        const crash = input.readCrash();
        if (
          crash === null ||
          preferences.crashReportsEnabled === false ||
          preferences.reportedCrashId === crash.id
        )
          return true;
        asked.add(environmentId);
        const result = await input.send(environmentId, crash).catch(() => undefined);
        if (result?.loggedCrashId !== crash.id) continue;
        if (input.readCrash()?.id === crash.id) await input.markReported(crash.id);
        return true;
      }
      return false;
    } catch (error) {
      // Without the mark, going on could log the same crash again.
      console.warn("[diagnostics] could not track the native crash report", error);
      return true;
    }
  };
  return (environmentIds) => {
    offered = offered.then((over) => over || offer(environmentIds));
    return offered;
  };
}
