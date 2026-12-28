import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Updates from "expo-updates";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { part, plural, T, useGT } from "gt-react-native";
import { useCallback, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  ConnectionTracesSwitch,
  connectionTracesAvailable,
} from "../observability/ConnectionTracesSwitch";
import { crashReportingAvailable, setCrashReportsEnabled } from "../observability/observe";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { connectionDiagnostics } from "@t3tools/client-runtime/connection";
import { useEnvironments } from "../../state/environments";
import { clearNativeCrash, readNativeCrash, usesNativeCrashRecord } from "../live-voice/liveVoice";
import { nativeCrashRecord } from "../live-voice/nativeCrash";
import {
  formatStartupCrashReport,
  parseStartupCrashRecords,
  type StartupCrashRecord,
} from "./crash-log-model";

// expo-updates retains only seven days of logs.
const LOG_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

type CrashLogState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "ready"; readonly records: ReadonlyArray<StartupCrashRecord> };

class CrashLogReadError extends Schema.TaggedError<CrashLogReadError>()("CrashLogReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not read the expo-updates log.";
  }
}

// Not kept alive: each visit to the screen re-reads the log.
const crashLogAtom = Atom.make(
  Effect.tryPromise({
    try: () => Updates.readLogEntriesAsync(LOG_WINDOW_MS),
    catch: (cause) => new CrashLogReadError({ cause }),
  }).pipe(
    Effect.map((entries): CrashLogState => ({
      status: "ready",
      records: parseStartupCrashRecords(entries),
    })),
    Effect.catch((error) =>
      Effect.logWarning("[diagnostics] could not read the expo-updates log", error).pipe(
        Effect.as<CrashLogState>({ status: "unavailable" }),
      ),
    ),
  ),
).pipe(Atom.withLabel("mobile:diagnostics-crash-log"));

// Fork APKs have no expo-updates log. They keep the last native crash instead.
const nativeCrashLogAtom = Atom.make(() => {
  const crash = readNativeCrash();
  return AsyncResult.success<CrashLogState>({
    status: "ready",
    records: crash === null ? [] : [nativeCrashRecord(crash)],
  });
}).pipe(Atom.withLabel("mobile:diagnostics-native-crash-log"));

const UNAVAILABLE_CRASH_LOG_ATOM = Atom.make(
  AsyncResult.success<CrashLogState>({ status: "unavailable" }),
);

function useCrashLogState(): CrashLogState {
  const result = useAtomValue(
    usesNativeCrashRecord
      ? nativeCrashLogAtom
      : Updates.isEnabled
        ? crashLogAtom
        : UNAVAILABLE_CRASH_LOG_ATOM,
  );
  return AsyncResult.isSuccess(result) ? result.value : { status: "loading" };
}

function appIdentity() {
  return {
    version: Constants.expoConfig?.version ?? "0.0.0",
    // EAS assigns build numbers remotely, so expo-constants never sees them;
    // only the installed binary knows its own.
    build: Application.nativeBuildVersion ?? "dev",
  };
}

export function SettingsDiagnosticsRouteScreen() {
  const insets = useSafeAreaInsets();
  const state = useCrashLogState();
  const gt = useGT();
  const refreshNativeCrashLog = useAtomRefresh(nativeCrashLogAtom);
  const [copied, setCopied] = useState(false);
  const { environments } = useEnvironments();

  const records = state.status === "ready" ? state.records : [];
  const copyReport = async () => {
    const ok = await tryCopyTextWithHaptic(formatStartupCrashReport(records, appIdentity()), {
      target: "crash report",
    });
    if (ok) setCopied(true);
  };

  return (
    <SettingsScreen title={gt`Diagnostics`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {crashReportingAvailable || usesNativeCrashRecord ? <CrashReportsSetting /> : null}
        {connectionTracesAvailable ? <ConnectionTracesSetting /> : null}

        {environments.length > 0 ? (
          <SettingsSection title={gt`T3 connections`}>
            {environments.map((environment, index) => (
              <T3ConnectionRow
                key={environment.environmentId}
                environmentId={environment.environmentId}
                label={environment.label}
                first={index === 0}
              />
            ))}
          </SettingsSection>
        ) : null}
        <SettingsSection title={usesNativeCrashRecord ? gt`Last crash` : gt`Startup crashes`}>
          {state.status === "loading" ? (
            <View className="items-center gap-3 px-6 py-8">
              <AppActivityIndicator />
              <Text className="text-center text-sm text-foreground-muted">
                <T>Reading crash log…</T>
              </Text>
            </View>
          ) : state.status === "unavailable" ? (
            <EmptyState
              icon="exclamationmark.triangle"
              title={gt`Crash log unavailable`}
              detail={gt`Startup crash records are only kept in store and TestFlight builds.`}
            />
          ) : records.length === 0 && usesNativeCrashRecord ? (
            <EmptyState
              icon="checkmark.circle"
              title={gt`No crash recorded`}
              detail={gt`If the app crashes, the details stay here until you clear them.`}
            />
          ) : records.length === 0 ? (
            <EmptyState
              icon="checkmark.circle"
              title={gt`No startup crashes`}
              detail={gt`Nothing has taken the app down during launch in the last 7 days.`}
            />
          ) : (
            records.map((record, index) => (
              <CrashRow key={record.timestamp} record={record} first={index === 0} />
            ))
          )}
        </SettingsSection>

        <View className="gap-3">
          <SettingsSection title={gt`Actions`}>
            <SettingsActionRow
              icon={copied ? "checkmark" : "doc.on.doc"}
              label={copied ? gt`Copied` : gt`Copy crash report`}
              disabled={state.status !== "ready" || (usesNativeCrashRecord && records.length === 0)}
              onPress={() => void copyReport()}
            />
            {usesNativeCrashRecord && records.length > 0 ? (
              <SettingsActionRow
                icon="trash"
                label={gt`Clear`}
                tone="danger"
                onPress={() => {
                  clearNativeCrash();
                  refreshNativeCrashLog();
                  setCopied(false);
                }}
              />
            ) : null}
          </SettingsSection>
          <Text className="px-2 text-sm leading-normal text-foreground-muted">
            {usesNativeCrashRecord ? (
              <T>
                Paste the report into a GitHub issue. It contains the app version, the device model,
                the Android version, the type of error, and where in the code it happened. It does
                not contain the error message.
              </T>
            ) : (
              <T>
                Paste the report into a GitHub issue. It contains the app version, the JavaScript
                error message, and the component stack. Error messages can quote values from the
                app, so read it over before sharing.
              </T>
            )}
          </Text>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

function CrashReportsSetting() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  // One change at a time, so a slow save never turns sending back on after a later opt-out.
  const [saving, setSaving] = useState(false);
  const gt = useGT();
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const enabled = AsyncResult.isSuccess(preferences)
    ? preferences.value.crashReportsEnabled !== false
    : true;

  const change = (value: boolean) => {
    setSaving(true);
    // Sending stops before the save and starts only after it.
    if (!value) void setCrashReportsEnabled(false);
    savePreferences({ crashReportsEnabled: value })
      .then((result) => {
        if (result._tag === "Failure") {
          console.warn("[diagnostics] could not save the crash report setting", result.cause);
          return value ? undefined : setCrashReportsEnabled(true);
        }
        return value ? setCrashReportsEnabled(true) : undefined;
      })
      .catch((error: unknown) => {
        console.warn("[diagnostics] could not apply the crash report setting", error);
      })
      .finally(() => setSaving(false));
  };

  return (
    <View className="gap-3">
      <SettingsSection title={gt`Crash reports`}>
        <SettingsSwitchRow
          icon="tray.and.arrow.up"
          label={gt`Send crash reports`}
          disabled={!ready || saving}
          value={enabled}
          onValueChange={change}
        />
      </SettingsSection>
      {crashReportingAvailable ? (
        <Text className="px-2 text-sm leading-normal text-foreground-muted">
          <T>
            When the app crashes or hits an error, it sends the error message, the stack trace, the
            app version, and the device model and OS version to the T3 Code team. Each launch also
            sends startup timings. Reports carry a random ID for this install.
          </T>
        </Text>
      ) : null}
      {usesNativeCrashRecord ? (
        <Text className="px-2 text-sm leading-normal text-foreground-muted">
          <T>
            When the app starts again after a crash, it sends the type of error, where in the code
            and when it happened, the device model, and the Android version to the server log of one
            of your connected environments. It does not send the error message.
          </T>
        </Text>
      ) : null}
    </View>
  );
}

function ConnectionTracesSetting() {
  const gt = useGT();
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Connection diagnostics`}>
        <ConnectionTracesSwitch />
      </SettingsSection>
      <Text className="px-2 text-sm leading-normal text-foreground-muted">
        {gt`When the app connects to a computer through ${{ product: "T3 Connect" }}, it sends the T3 Code team how long each step took, any error type, an ID for this app session, and the app version. Traces never include your threads, prompts, or code.`}
      </Text>
    </View>
  );
}

function T3ConnectionRow(props: {
  readonly environmentId: string;
  readonly label: string;
  readonly first: boolean;
}) {
  const { environmentId } = props;
  const subscribe = useCallback(
    (listener: () => void) => connectionDiagnostics.subscribe(environmentId, listener),
    [environmentId],
  );
  const getSnapshot = () => connectionDiagnostics.snapshot(environmentId);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const rtt = snapshot.recentRttMs.at(-1);
  const gt = useGT();
  const rttText = rtt === undefined ? gt`n/a` : `${Math.round(rtt)} ms`;
  const reconnects = snapshot.reconnects;
  return (
    <View className={props.first ? "gap-1.5 p-4" : "gap-1.5 border-t border-border-subtle p-4"}>
      <Text className="text-base text-foreground">{props.label}</Text>
      <Text className="text-sm text-foreground-muted">
        {gt`${{ phase: snapshot.phase }} · RTT ${{ rtt: rttText }} · ${plural(
          { reconnects },
          {
            one: part`${{ reconnects }} reconnect`,
            other: part`${{ reconnects }} reconnects`,
          },
        )}`}
      </Text>
    </View>
  );
}

function EmptyState(props: {
  readonly icon: "exclamationmark.triangle" | "checkmark.circle";
  readonly title: string;
  readonly detail: string;
}) {
  return (
    <View className="items-center gap-2 px-6 py-8">
      <SymbolView
        name={props.icon}
        size={28}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="text-center text-base text-foreground">{props.title}</Text>
      <Text className="text-center text-sm text-foreground-muted">{props.detail}</Text>
    </View>
  );
}

function CrashRow(props: { readonly record: StartupCrashRecord; readonly first: boolean }) {
  const { record } = props;
  return (
    <View className={props.first ? "gap-1.5 p-4" : "gap-1.5 border-t border-border-subtle p-4"}>
      <Text className="text-xs text-foreground-muted">
        {new Date(record.timestamp).toLocaleString()}
      </Text>
      <Text selectable className="text-base leading-snug text-danger-foreground">
        {record.description}
      </Text>
      {record.frames.length > 0 ? (
        <Text selectable className="font-mono text-xs leading-snug text-foreground-muted">
          {record.frames.slice(0, 4).join("\n")}
        </Text>
      ) : null}
    </View>
  );
}
