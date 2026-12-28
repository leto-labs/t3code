import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceClientCrash,
  LiveVoiceReportTimingResult,
} from "@t3tools/contracts/liveVoice";
import { describe, expect, it, vi } from "vite-plus/test";

import { formatStartupCrashReport } from "../diagnostics/crash-log-model";
import { createNativeCrashReport, nativeCrashRecord, parseNativeCrash } from "./nativeCrash";

const crash: LiveVoiceClientCrash = {
  id: "92df7d1b-606b-4495-8cee-01a98ed8bee5",
  occurredAt: "2026-12-28T10:00:00.000Z",
  source: "android_native",
  androidSdk: 36,
  deviceModel: "Pixel 9",
  exceptionClass: "java.lang.RuntimeException",
  causeClass: "java.lang.SecurityException",
  frames: ["expo.modules.t3livevoice.LiveVoiceAudio.route(LiveVoiceAudio.kt:80)"],
};
const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");

describe("native crash record", () => {
  it("reads only a file that is a clean record", () => {
    expect(parseNativeCrash(JSON.stringify(crash))).toEqual(crash);
    const withMessage = { ...crash, exceptionClass: "Error: /home/me" };
    for (const file of [null, undefined, "{", JSON.stringify(withMessage)])
      expect(parseNativeCrash(file)).toBeNull();
  });

  it("copies as a startup crash report", () => {
    expect(
      formatStartupCrashReport([nativeCrashRecord(crash)], { version: "0.1.18", build: "7" }),
    ).toBe(
      [
        "T3 Code 0.1.18 (7)",
        "",
        "--- 2026-12-28T10:00:00.000Z ---",
        "android_native · Pixel 9 · Android SDK 36",
        "java.lang.RuntimeException: java.lang.SecurityException",
        "    at expo.modules.t3livevoice.LiveVoiceAudio.route(LiveVoiceAudio.kt:80)",
      ].join("\n"),
    );
  });
});

describe("createNativeCrashReport", () => {
  /** What outlives a launch of the app: the crash file and the preferences. */
  const phone = (
    preferences: { crashReportsEnabled?: boolean; reportedCrashId?: string } = {},
  ) => ({
    crash: crash as LiveVoiceClientCrash | null,
    preferences,
  });
  function launch(
    on: ReturnType<typeof phone>,
    answer: (id: EnvironmentId) => LiveVoiceReportTimingResult | undefined = () => ({
      loggedCrashId: on.crash!.id,
    }),
  ) {
    const send = vi.fn(async (id: EnvironmentId, _crash: LiveVoiceClientCrash) => answer(id));
    const offer = createNativeCrashReport({
      readCrash: () => on.crash,
      loadPreferences: async () => on.preferences,
      send,
      markReported: async (reportedCrashId) => {
        on.preferences = { ...on.preferences, reportedCrashId };
      },
    });
    return { offer, asked: () => send.mock.calls.map(([id]) => id) };
  }

  it("sends a crash to one environment and never again, and a newer one after it", async () => {
    const on = phone();
    const app = launch(on);
    expect(await app.offer([])).toBe(false);
    expect(await Promise.all([app.offer([first]), app.offer([first, second])])).toEqual([
      true,
      true,
    ]);
    expect(app.asked()).toEqual([first]);
    expect(on.crash).toBe(crash);

    const next = launch(on);
    expect(await next.offer([first])).toBe(true);
    expect(next.asked()).toEqual([]);

    on.crash = { ...crash, id: "92df7d1b-606b-4495-8cee-01a98ed8bee6" };
    const newer = launch(on);
    expect(await newer.offer([first])).toBe(true);
    expect(newer.asked()).toEqual([first]);
  });

  it.each([
    [
      "refuses",
      () => {
        throw new Error("not allowed");
      },
    ],
    ["is too old to log it", () => undefined],
  ])("moves on from an environment that %s, without asking it again", async (_name, answer) => {
    const on = phone();
    const app = launch(on, (id) => (id === first ? answer() : { loggedCrashId: crash.id }));
    expect(await app.offer([first])).toBe(false);
    expect(await app.offer([first])).toBe(false);
    expect(app.asked()).toEqual([first]);
    expect(on.preferences.reportedCrashId).toBeUndefined();
    expect(await app.offer([first, second])).toBe(true);
    expect(app.asked()).toEqual([first, second]);
    expect(on.preferences.reportedCrashId).toBe(crash.id);
  });

  it("sends nothing while crash reports are off, or once they are turned off", async () => {
    const off = launch(phone({ crashReportsEnabled: false }));
    expect(await off.offer([first])).toBe(true);
    expect(off.asked()).toEqual([]);

    const on = phone();
    const app = launch(on, () => {
      on.preferences = { crashReportsEnabled: false };
      return undefined;
    });
    expect(await app.offer([first, second])).toBe(true);
    expect(app.asked()).toEqual([first]);
  });

  it.each([
    ["and was not logged", undefined],
    ["and was logged", { loggedCrashId: crash.id }],
  ])("stops when the user clears the record while it is sent %s", async (_name, result) => {
    const on = phone();
    const app = launch(on, () => {
      on.crash = null;
      return result;
    });
    expect(await app.offer([first, second])).toBe(true);
    expect(app.asked()).toEqual([first]);
    expect(on.preferences.reportedCrashId).toBeUndefined();
  });
});
