import type { SpokenModelPick } from "./liveVoiceSelection.ts";
import { normalizeSpokenDigits } from "./liveVoiceSpokenNumbers.ts";
import { withoutLeadIn } from "./liveVoiceThreadMatch.ts";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import {
  isProviderAvailable,
  isProviderSnapshotPickerReady,
  resolveProvidersForCwd,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import { readAutoPools, resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import {
  createModelSelection,
  modelSelectionCommandType,
  selectableProviderOptionChoices,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";
import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const SWITCH =
  /^(switch (?:the model )?to|(?:set|change) the model to|switch it to|upgrade to|go back to|use|pick|select)\s+/iu;
const FOLLOW_UP = /(?:,\s*(?:and\s+|then\s+)?|\.\s+(?:then\s+)?|\s+and(?: then)?\s+)/giu;
const trailingCourtesy = /(?:[, ]+(?:please|thanks|thank you))+[.!?]*$/iu;
const DEFAULT_OPTIONS =
  "none minimal low medium high xhigh extra-high max fast ultrafast ultra-fast standard normal".split(
    " ",
  );
const optionWords = (text: string) => normalizeSearchText(text).replace(/[^\p{L}\p{N}]+/gu, "");
const words = (text: string) =>
  normalizeSpokenDigits(normalizeSearchText(text))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/(?<=\d) point (?=\d)/gu, " ")
    .trim();
const bareNavigation =
  /^(?:chat|composer|default|auto|dev|next|preview|main|dark mode|previous one|first option)$/iu;
const trimTarget = (text: string) =>
  text
    .trim()
    .replace(/[.!?]+$/u, "")
    .replace(/^(?:like |the |a |an )+/iu, "")
    .replace(/(?:[, ]+(?:please|now|again|instead|for now|there))+$/iu, "")
    .trim();

const optionPresets = DEFAULT_OPTIONS.map(words);

function followUpOf(request: string) {
  return Array.from(request.matchAll(FOLLOW_UP)).find((split) => {
    const tail = words(request.slice(split.index + split[0].length));
    return !optionPresets.some((preset) => tail === preset || tail.startsWith(`${preset} `));
  });
}

export const asksWhichModel = (text: string) =>
  /^switch (?:models|(?:the )?model|to (?:another|a different|a faster|a slower) model)[.!?]*$/iu.test(
    withoutLeadIn(text).replace(trailingCourtesy, ""),
  );

export const modelSwitchRequest = (text: string) => {
  const request = withoutLeadIn(
    withoutLeadIn(text).replace(/^switch the model(?:,? i think)?[.!]\s*/iu, ""),
  );
  const match = SWITCH.exec(request);
  const prefix = match?.[1]?.toLowerCase();
  if (!match || !prefix) return undefined;
  const rest = request.slice(match[0].length).replace(trailingCourtesy, "");
  const explicit = prefix.includes("the model");
  const split = prefix.startsWith("switch") || explicit ? followUpOf(rest) : undefined;
  const name = trimTarget(rest.slice(0, split?.index));
  if (!/\p{L}/u.test(name) || (!explicit && bareNavigation.test(name))) return undefined;
  return {
    name,
    partial: explicit || prefix === "switch to",
    followUp: split && rest.slice(split.index + split[0].length).trim(),
  };
};

export const classifiedModelRequest = (text: string) => {
  const request = withoutLeadIn(text).replace(trailingCourtesy, "");
  const split = followUpOf(request);
  const setting = /^(?:set|switch|change) (?:the )?(?:model|text agent) to (.+)$/iu.exec(
    request,
  )?.[1];
  if (
    /^(?:is|are|should|what|why|which|don['’]t|do not|add|explain|show|never mind|forget it)\b/iu.test(
      request,
    ) ||
    /\b(?:in (?:the )?config|model list|to include)\b/iu.test(request) ||
    (setting !== undefined &&
      DEFAULT_OPTIONS.includes(words(setting).replace(/ (?:reasoning|effort|speed|mode)$/u, ""))) ||
    (/^(?:use|pick|select)\b/iu.test(request) &&
      (split !== undefined || /\bto\s+\p{L}/iu.test(request)))
  )
    return undefined;
  return {
    name: trimTarget(request.slice(0, split?.index)),
    followUp: split && request.slice(split.index + split[0].length).trim(),
  };
};

interface ModelCandidate {
  readonly provider: ServerProvider;
  readonly model: ServerProviderModel;
  readonly pooled: boolean;
  readonly eligible: boolean;
}

type SpokenOption = ProviderOptionSelection & {
  readonly names: ReadonlyArray<string>;
  readonly group: "effort" | "speed";
};

function spokenOptions(model: ServerProviderModel) {
  return (model.capabilities?.optionDescriptors ?? []).flatMap<SpokenOption>((option) => {
    if (option.role === "mode") return [];
    if (option.type === "boolean")
      return option.id === "fastMode"
        ? [
            { id: option.id, value: true, names: ["fast"], group: "speed" },
            { id: option.id, value: false, names: ["standard", "normal"], group: "speed" },
          ]
        : [];
    const group =
      option.id === "serviceTier"
        ? "speed"
        : option.role === "reasoning" ||
            /^(?:reasoning_?effort|effort(?:level)?|thinkinglevel)$/iu.test(option.id)
          ? "effort"
          : undefined;
    if (!group) return [];
    return selectableProviderOptionChoices(option).map(({ id, label }) => ({
      id: option.id,
      value: id,
      names: [
        id,
        label,
        ...(group === "speed" && id === "priority" && optionWords(label) !== "ultrafast"
          ? ["fast"]
          : []),
        ...(group === "speed" && id === "default" ? ["standard", "normal"] : []),
      ],
      group,
    }));
  });
}

function splitModelOptions(request: string, offered: ReturnType<typeof spokenOptions>) {
  let name = words(request);
  const options: string[] = [];
  const modifiers = [
    ...new Set([...DEFAULT_OPTIONS, ...offered.flatMap(({ names }) => names)].map(words)),
  ].toSorted((left, right) => right.length - left.length);
  while (name.includes(" ")) {
    const target = name.replace(/ (?:reasoning|effort|speed|mode)$/u, "");
    const modifier = modifiers.find((word) => target.endsWith(` ${word}`));
    if (modifier === undefined) break;
    options.unshift(modifier === "ultra fast" ? "ultrafast" : modifier);
    name = target
      .slice(0, -(modifier.length + 1))
      .replace(/ (?:on|at|with|and|reasoning|effort|speed)$/u, "");
  }
  return { name, options };
}

function modelNames({ provider, model }: ModelCandidate) {
  const name = words(model.name);
  const short = words(model.shortName ?? model.name);
  const version = name.slice(name.lastIndexOf(short) + short.length).trim();
  const names = [
    name,
    short,
    words(model.slug),
    ...(model.aliases ?? []).map(words),
    ...(name.includes(short) && /^\d+(?: \d+)*$/u.test(version) ? [`${short} ${version}`] : []),
  ];
  const instance = provider.displayName && words(provider.displayName);
  return instance ? [...names, ...names.map((name) => `${instance} ${name}`)] : names;
}

const preview = /\b(?:preview|experimental|alpha|beta|nightly|canary|rc\d*)\b/u;
const versionNumber = /\b\d+(?: \d+)*\b/u;
const compactVersion = (name: string) => (/\d/u.test(name) ? name.replaceAll(" ", "") : name);

function preferredVersion<Candidate extends ModelCandidate>(matches: ReadonlyArray<Candidate>) {
  const versions = matches.map((candidate) => {
    const { provider, model } = candidate;
    const name = words(model.name);
    return {
      candidate,
      family: name.replace(preview, "").replace(versionNumber, "").trim().replace(/ +/gu, " "),
      version: name.match(versionNumber)?.[0] ?? "",
      provider: provider.instanceId,
      subProvider: model.subProvider,
      regular: !model.isCustom && !preview.test(`${name} ${words(model.slug)}`),
    };
  });
  const [first] = versions;
  if (
    !first ||
    !versions.every(
      ({ family, version, provider, subProvider }) =>
        version !== "" &&
        family === first.family &&
        provider === first.provider &&
        subProvider === first.subProvider,
    )
  )
    return undefined;
  const regular = versions.filter(({ regular }) => regular);
  if (new Set(regular.map(({ version }) => version)).size !== regular.length) return undefined;
  return (
    regular.find(({ candidate }) => candidate.model.isDefault) ??
    regular.toSorted((left, right) =>
      right.version.localeCompare(left.version, "en", { numeric: true }),
    )[0]
  )?.candidate;
}

function nameIn(text: string, names: ReadonlyArray<string>) {
  const tokens = text.split(" ");
  const labels = new Set(names.filter((label) => !bareNavigation.test(label)).map(compactVersion));
  const longest = Math.max(...Array.from(labels, (label) => label.length));
  for (let start = 0; start < tokens.length; start += 1) {
    let name = "";
    for (let end = start; end < tokens.length; end += 1) {
      name = name ? `${name} ${tokens[end]}` : tokens[end]!;
      const compact = compactVersion(name);
      if (compact.length > longest) break;
      if (labels.has(compact) && !/^\d+$/u.test(tokens[end + 1] ?? ""))
        return { name, start, end, suffix: tokens.slice(end + 1).join(" ") };
    }
  }
  return undefined;
}

function matchModelName(
  request: string,
  candidates: ReadonlyArray<ModelCandidate>,
  mode: "exact" | "partial" | "classified",
) {
  if (!/\p{L}/u.test(request)) return { kind: "none" as const };
  const matches = candidates.flatMap((candidate) => {
    const labels = modelNames(candidate);
    const full = words(request);
    const parsed = labels.includes(full)
      ? { name: full, options: [] }
      : splitModelOptions(request, spokenOptions(candidate.model));
    const { name, options } = parsed;
    const names = labels
      .flatMap((label) => [
        label,
        label.replace(/^[\p{L}]+ \d+(?: \d+)? /u, "").replace(/(?: \d+)+$/u, ""),
      ])
      .filter((label) => /\p{L}/u.test(label));
    const compact = compactVersion(name);
    let rank = names.some((label) => compactVersion(label) === compact) ? 300 : 0;
    let named = name;
    let pickedOptions = options;
    let mention: ReturnType<typeof nameIn>;
    if (rank === 0 && mode === "classified") {
      const contained = nameIn(full, names);
      if (contained) {
        mention = contained;
        rank = 300;
        named = contained.name;
        pickedOptions = splitModelOptions(
          `${contained.name} ${contained.suffix}`,
          spokenOptions(candidate.model),
        ).options;
      }
    }
    if (
      rank === 0 &&
      mode === "partial" &&
      name.length >= 3 &&
      !/\b(?:to|in|for|thread|project|file|tab|mode)\b/u.test(name) &&
      names.some((label) => ` ${label}`.includes(` ${name}`))
    )
      rank = 1;
    return rank === 0 ? [] : [{ ...candidate, options: pickedOptions, mention, named, rank }];
  });
  const available = matches.filter(
    ({ eligible, mention }) =>
      eligible &&
      (!mention ||
        !matches.some(
          ({ mention: longer }) =>
            longer &&
            longer.start <= mention.start &&
            longer.end >= mention.end &&
            longer.end - longer.start > mention.end - mention.start,
        )),
  );
  if (available.length === 0)
    return { kind: matches.length > 0 ? ("unavailable" as const) : ("none" as const) };
  const best = Math.max(...available.map(({ rank }) => rank));
  const sameRank = available.filter(({ rank }) => rank === best);
  const preferred = sameRank.filter(
    (candidate) =>
      candidate.pooled ||
      !sameRank.some(
        (other) =>
          other.pooled &&
          other.provider.driver === candidate.provider.driver &&
          other.model.slug === candidate.model.slug,
      ),
  );
  const generic = preferred.some(({ named }) => named === "mini");
  const version =
    preferred.length > 1 &&
    best === 300 &&
    !generic &&
    preferred.every(({ named }) => !/\d/u.test(named))
      ? preferredVersion(preferred)
      : undefined;
  const first = version ?? preferred[0];
  if (first === undefined) return { kind: "none" as const };
  const { provider, model, options } = first;
  const offered = spokenOptions(model);
  const selections: ProviderOptionSelection[] = [];
  const applied: string[] = [];
  const unsupported: string[] = [];
  const groups = new Set<string>();
  for (const word of options.toReversed()) {
    const option = offered.find(({ names }) =>
      names.some((name) => optionWords(name) === optionWords(word)),
    );
    if (!option) {
      unsupported.unshift(word);
      continue;
    }
    if (groups.has(option.group)) continue;
    groups.add(option.group);
    selections.unshift({ id: option.id, value: option.value });
    applied.unshift(word);
  }
  const label =
    preferred.filter((other) => other.model.name === model.name).length > 1
      ? `${model.name} on ${provider.displayName ?? provider.instanceId}`
      : model.name;
  const selection = createModelSelection(
    provider.instanceId,
    model.slug,
    model.capabilities ? withImplicitFastModeDefault(model.capabilities, selections) : selections,
  );
  return {
    kind:
      (preferred.length > 1 && version === undefined) || best === 1 || generic
        ? ("unsure" as const)
        : ("match" as const),
    label,
    selection,
    applied,
    unsupported,
  };
}

/** Ordinary words that speech recognition writes for a model's name. */
const asModelName = (text: string) =>
  text
    .replace(/\b(?:sole|soul)\b/giu, "Sol")
    .replace(/\b(?:cloud|clawed)\b(?=\s+\p{L})/giu, "Claude");

/** Takes such words for a name only where nothing else fits. */
export function matchSpokenModel(
  request: string,
  candidates: ReadonlyArray<ModelCandidate>,
  mode: "exact" | "partial" | "classified" = "partial",
) {
  const match = matchModelName(request, candidates, mode);
  return match.kind === "none" ? matchModelName(asModelName(request), candidates, mode) : match;
}

type ModelMatch = Extract<ReturnType<typeof matchSpokenModel>, { selection: ModelSelection }>;
export interface PendingModelSwitch {
  readonly target: ModelMatch | null;
  readonly followUp: string | undefined;
}

export type ModelSwitchAction = {
  readonly kind: "model";
  readonly apply: Effect.Effect<{
    readonly confirmation: string;
    readonly pending?: PendingModelSwitch;
    readonly pick?: SpokenModelPick;
    readonly followUp?: string;
  }>;
};

export const makeLiveVoiceModelSwitch = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const catalog = Effect.fn("LiveVoiceModelSwitch.catalog")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    const project = yield* projects.get(thread.projectId);
    const snapshot = yield* settings.getSettings;
    const cwd = thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot;
    const pools = readAutoPools(snapshot.providerInstances);
    const providers = resolveProvidersForCwd(yield* registry.getProviders, cwd);
    const models = providers.flatMap((provider) => {
      const { instanceId } = provider;
      const eligible =
        provider.enabled &&
        provider.installed &&
        isProviderAvailable(provider) &&
        isProviderSnapshotPickerReady(provider) &&
        resolveReportedProviderEnabled(snapshot, thread.projectId, provider) &&
        (settings.managedPolicy === undefined ||
          isManagedDriverAllowed(settings.managedPolicy, provider.driver)) &&
        !pools.some(({ memberIds }) => memberIds.includes(instanceId));
      const pooled = pools.some((pool) => pool.instanceId === instanceId);
      const hidden = snapshot.providerModelPreferences?.[instanceId]?.hiddenModels ?? [];
      return provider.models.map((model) => ({
        provider,
        model,
        pooled,
        eligible:
          eligible &&
          (!model.subProvider ||
            !provider.subProviders?.some(
              ({ name, unavailableReason }) =>
                name === model.subProvider && unavailableReason !== undefined,
            )) &&
          (model.isCustom || !hidden.includes(model.slug)),
      }));
    });
    return { thread, cwd, models };
  });
  const validate = Effect.fn("LiveVoiceModelSwitch.validate")(function* (
    threadId: ThreadId,
    selection: ModelSelection,
  ) {
    const { thread, models, cwd } = yield* catalog(threadId);
    const candidate = models.find(
      ({ eligible, provider, model }) =>
        eligible && provider.instanceId === selection.instanceId && model.slug === selection.model,
    );
    if (!candidate) return "That model isn't available for this thread.";
    const { instanceId, supportedRuntimeModes } = candidate.provider;
    const limits =
      cwd === undefined ? [] : yield* registry.runtimeModeLimits({ instanceId, scanCwd: cwd });
    if (
      (supportedRuntimeModes?.length && !supportedRuntimeModes.includes(thread.runtimeMode)) ||
      limits.some(({ mode }) => mode === thread.runtimeMode) ||
      isRuntimeModeAbove(thread.runtimeMode, settings.managedPolicy?.limits?.maxRuntimeMode)
    )
      return "That model can't run with this thread's permissions.";
    const supported = spokenOptions(candidate.model);
    if (
      selection.options?.some(
        ({ id, value }) => !supported.some((option) => option.id === id && option.value === value),
      )
    )
      return "That model's options changed. Please ask again.";
    return undefined;
  });
  const cannotSwitch = { confirmation: "I couldn't switch models. You can try again." };
  const apply = Effect.fn("LiveVoiceModelSwitch.apply")(function* (
    threadId: ThreadId,
    target: ModelMatch,
    followUp: string | undefined,
    commandId: CommandId,
    isCurrent: () => boolean,
  ) {
    const { selection, label, applied, unsupported } = target;
    const check = validate(threadId, selection).pipe(
      Effect.orElseSucceed(() => cannotSwitch.confirmation),
    );
    const problem = yield* check;
    if (problem) return { confirmation: problem };
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES,
    });
    if (!isCurrent()) return cannotSwitch;
    const after = yield* threads.getThreadEventSequence(threadId);
    const saved =
      runs.length === 0
        ? yield* threads
            .dispatch({
              type: modelSelectionCommandType(thread.providerInstanceId, selection),
              threadId,
              commandId,
              modelSelection: selection,
            })
            .pipe(
              Effect.catchTags({ OrchestratorProviderSelectionBusyError: () => Effect.undefined }),
            )
        : undefined;
    return {
      confirmation: `Now on ${label}${applied.length > 0 ? `, ${applied.join(", ")}` : ""}.${unsupported.length > 0 ? ` ${unsupported.join(" and ")} unavailable.` : ""}`,
      pick: {
        commandId,
        selection,
        after: saved?.sequence ?? after,
        previous: thread.modelSelection,
        check,
      },
      ...(followUp ? { followUp } : {}),
    };
  });
  return {
    match: (threadId: ThreadId, name: string, mode: Parameters<typeof matchSpokenModel>[2]) =>
      catalog(threadId).pipe(
        Effect.map(({ models }) => matchSpokenModel(name, models, mode)),
        Effect.orElseSucceed(() => ({ kind: "none" as const })),
      ),
    apply: (...args: Parameters<typeof apply>) =>
      apply(...args).pipe(Effect.orElseSucceed(() => cannotSwitch)),
  };
});
