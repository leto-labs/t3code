import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { liveVoiceKey } from "@t3tools/client-runtime/live-voice";
import { createStageEnvironment } from "@t3tools/client-runtime/state/stage";
import {
  createStageWindowControls,
  expandStageFold,
  focusedStagePane,
  isStageWorkspacePath,
  matchesStageArrangement,
  replaceStagePaneItems,
  settleStagePanes,
  splitStageItem,
  zoomStage,
  type StageChange,
  type StageControlBindings,
} from "@t3tools/client-runtime/stage";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  stageSidebarRequest,
  type StageItem,
  type StageSidebarReport,
  type StageSidebarRequest,
  type StageSyncInput,
  type StagePane,
  type StagePaneIndex,
  type StageSnapshot,
  type StageUserSelection,
  type StageViewport,
  type StageWindow,
} from "@t3tools/contracts/stage";

import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../rightPanelStore";
import type { ThreadPanelPresentation } from "../rightPanelLayout";
import { liveVoiceCalls } from "./liveVoice";

export const stageEnvironment = createStageEnvironment(connectionAtomRuntime, appAtomRegistry);
const panels = new Map<string, ReturnType<typeof connectRightPanelStage>>();
type StageSizing = Pick<
  StageChange,
  "chatWidthPct" | "rows" | "columnRatios" | "rowRatios" | "scale" | "panes"
>;
/** Kept apart from `panels`: a thread's panel can mount before its Stage connects. */
const viewportMeasures = new Map<string, () => StageViewport | null>();
/** How the window showing a thread shows its Stage. */
const windows = new Map<string, StageWindow["sheet"]>();
/** Whether the window showing a thread shows the thread list, with or without anything on its Stage. */
const sidebars = new Map<string, () => Pick<StageSyncInput, "sidebar" | "sidebarVisible">>();

function toStageItem(surface: RightPanelSurface): StageItem | undefined {
  switch (surface.kind) {
    case "file": {
      if (surface.attachment || !isStageWorkspacePath(surface.relativePath)) return;
      const highlight =
        surface.highlight ??
        (surface.revealLine === null
          ? undefined
          : { startLine: surface.revealLine, endLine: surface.revealLine });
      return {
        id: surface.id,
        kind: "file",
        path: surface.relativePath,
        ...(surface.snippet ? { snippet: surface.snippet } : {}),
        ...(highlight ? { highlight } : {}),
        ...(surface.highlights ? { highlights: surface.highlights } : {}),
        ...(surface.dimOthers ? { dimOthers: true } : {}),
        ...(surface.foldedRanges ? { foldedRanges: surface.foldedRanges } : {}),
        ...(surface.reveal ? { reveal: surface.reveal } : {}),
        ...(surface.title ? { title: surface.title } : {}),
      };
    }
    case "diff":
      if (surface.stageDiff?.path !== undefined && !isStageWorkspacePath(surface.stageDiff.path))
        return;
      return surface.stageDiff ?? { id: surface.id, kind: "diff" };
    case "html":
      return {
        id: surface.id,
        kind: "html",
        artifactId: surface.artifactId,
        ...(surface.title ? { title: surface.title } : {}),
      };
    case "diagram":
      return surface;
  }
}

function connectRightPanelStage(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  const channel = stageEnvironment.acquire(ref);
  const isOnCall = () =>
    liveVoiceCalls.getSnapshot().has(liveVoiceKey(ref.environmentId, ref.threadId));
  let onCall = isOnCall();
  const controls = createStageWindowControls(randomUUID());
  let projecting = false;
  let applyingLocal = false;
  const project = () => {
    const snapshot = channel.getSnapshot();
    if (!snapshot) return;
    projecting = true;
    useRightPanelStore.getState().applyStage(ref, snapshot, !applyingLocal);
    projecting = false;
    controls.receive(snapshot, onCall);
  };
  const unfollowViewport = channel.viewport.follow(() => {
    if (!appAtomRegistry.get(stageEnvironment.permissionAtom(ref.environmentId))) return null;
    const viewport = channel.getSnapshot()?.panes.length ? viewportMeasures.get(key)?.() : null;
    const sidebar = sidebars.get(key)?.();
    const sheet = windows.get(key);
    const shownIn = sheet && { sheet, scalesCode: true, ...controls.report() };
    return viewport || sidebar || shownIn
      ? {
          ...(viewport ? { viewport } : {}),
          ...sidebar,
          ...(shownIn ? { window: shownIn } : {}),
          onCall,
        }
      : null;
  });
  // Every spoken word is news of a call, and only its start and its end are for the Stage.
  const unfollowCall = liveVoiceCalls.subscribe(() => {
    if (onCall === isOnCall()) return;
    onCall = !onCall;
    channel.viewport.changed();
  });
  const unfollowStage = channel.subscribe(project);
  project();

  const unfollowPanel = useRightPanelStore.subscribe((next, prev) => {
    if (projecting || !appAtomRegistry.get(stageEnvironment.permissionAtom(ref.environmentId)))
      return;
    const before = selectThreadRightPanelState(prev.byThreadKey, ref);
    const after = selectThreadRightPanelState(next.byThreadKey, ref);
    if (after === before) return;
    const stage = channel.getSnapshot();
    if (!stage) return;
    const userAction =
      next.userActionRevisionByThreadKey[key] !== prev.userActionRevisionByThreadKey[key];
    if (!userAction && after.maximized === before.maximized) return;
    const byId = new Map<string, RightPanelSurface>(
      after.surfaces.map((surface) => [surface.id, surface]),
    );
    const oldById = new Map(before.surfaces.map((surface) => [surface.id, surface]));
    const focused = byId.get(after.activeSurfaceId ?? "");
    const relevant =
      before.isOpen !== after.isOpen ||
      before.maximized !== after.maximized ||
      before.activeSurfaceId !== after.activeSurfaceId ||
      before.surfaces !== after.surfaces;
    if (!relevant) return;
    const touched = after.surfaces.filter(
      (surface) =>
        oldById.get(surface.id) !== surface ||
        (focused === surface && before.activeSurfaceId !== surface.id),
    );
    const replacements = new Map<string, StageItem>(
      touched.flatMap((surface) => {
        const item = toStageItem(surface);
        return item ? [[surface.id, item] as const] : [];
      }),
    );
    const claimed = new Set<string>();
    const focusedItem = focused ? replacements.get(focused.id) : undefined;
    const order = new Map(
      after.surfaces.map(({ id }, index) => [replacements.get(id)?.id ?? id, index]),
    );
    let activePane = stage.activePane;
    const panes: StagePane[] = stage.panes.map((pane) => {
      const items = pane.items.flatMap((item) => {
        if (
          !byId.has(item.id) ||
          ("path" in item && item.path !== undefined && !isStageWorkspacePath(item.path))
        )
          return [];
        const updated = replacements.get(item.id) ?? item;
        claimed.add(updated.id);
        return [updated];
      });
      if (focused && items.some(({ id }) => id === (focusedItem?.id ?? focused.id))) {
        activePane = pane.paneIndex;
      }
      return replaceStagePaneItems(pane, items);
    });
    const newItems = [...replacements.values()].filter(({ id }) => !claimed.has(id));
    const target = panes[activePane - 1] ?? { paneIndex: 1, items: [], activeItemId: null };
    if (newItems.length > 0)
      panes[activePane - 1] = replaceStagePaneItems(target, [...target.items, ...newItems]);
    const focusedId = focusedItem?.id ?? focused?.id ?? null;
    const arranged = panes.map((pane) => ({
      ...pane,
      activeItemId: pane.items.some(({ id }) => id === focusedId) ? focusedId : pane.activeItemId,
      items: pane.items.toSorted((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)),
    }));
    const layout = after.isOpen ? (after.maximized ? "stage" : "split") : "chat";
    const change = settleStagePanes({ ...stage, layout }, arranged, activePane);
    const selectedPath = stage.selection?.path;
    const selectionClosed =
      selectedPath !== undefined &&
      stage.panes.some(({ items }) =>
        items.some((item) => item.kind === "file" && item.path === selectedPath),
      ) &&
      !change.panes?.some(({ items }) =>
        items.some((item) => item.kind === "file" && item.path === selectedPath),
      );
    if (!selectionClosed && matchesStageArrangement(stage, change)) return;
    applyingLocal = true;
    channel.update(selectionClosed ? { ...change, selection: null } : change);
    applyingLocal = false;
  });
  return {
    channel,
    controls,
    readers: 0,
    /** Keeps the tab the user is on, which need not be the Stage's. */
    arrange(change: StageSizing) {
      applyingLocal = true;
      channel.update(change);
      applyingLocal = false;
    },
    dispose: () => {
      unfollowPanel();
      unfollowCall();
      unfollowViewport();
      unfollowStage();
      channel.release();
    },
  };
}

export function followRightPanelStage(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  const panel = panels.get(key) ?? connectRightPanelStage(ref);
  panels.set(key, panel);
  panel.readers++;
  return () => {
    if (--panel.readers > 0) return;
    panels.delete(key);
    panel.dispose();
  };
}

export function moveFileIntoStagePane(ref: ScopedThreadRef, surfaceId: string, maxColumns: number) {
  const channel = panels.get(scopedThreadKey(ref))?.channel;
  const stage = channel?.getSnapshot();
  if (stage && appAtomRegistry.get(stageEnvironment.permissionAtom(ref.environmentId))) {
    channel?.update(splitStageItem(stage, surfaceId, maxColumns));
  }
}

export function arrangeStage(ref: ScopedThreadRef, change: StageSizing) {
  panels.get(scopedThreadKey(ref))?.arrange(change);
}

/** Zooms one pane with `paneIndex`, which without a scale goes back to the Stage's, or all of them. */
export function zoomStagePanes(
  ref: ScopedThreadRef,
  scale: number | undefined,
  paneIndex: StagePaneIndex | undefined,
) {
  const stage = panels.get(scopedThreadKey(ref))?.channel.getSnapshot();
  if (!stage) return;
  arrangeStage(
    ref,
    paneIndex === undefined ? zoomStage(stage, scale ?? 1) : zoomStage(stage, scale, paneIndex),
  );
}

/** The shell owns the list across route changes. A fresh request can beat the first subscription. */
export function createStageSidebar() {
  let visible = true;
  let measurements: StageSidebarReport | undefined;
  let filters: Pick<StageSidebarReport, "filterQuery" | "groupId"> = {};
  let onFilter: ((request: StageSidebarRequest) => void) | undefined;
  let followed: ScopedThreadRef | undefined;
  const applied = new Map<string, string>();
  return {
    changed(next: boolean, report: StageSidebarReport | undefined) {
      visible = next;
      measurements = report;
      if (filters.groupId && report?.threadGroupsEnabled === false) onFilter?.({ groupId: null });
      if (followed) noteStageViewChange(followed);
    },
    filtersChanged(next: typeof filters) {
      filters = next;
      if (followed) noteStageViewChange(followed);
    },
    listenForFilters(handler: NonNullable<typeof onFilter>) {
      onFilter = handler;
      return () => {
        if (onFilter === handler) onFilter = undefined;
      };
    },
    follow(ref: ScopedThreadRef, apply: ((request: StageSidebarRequest) => void) | undefined) {
      const key = scopedThreadKey(ref);
      const release = followRightPanelStage(ref);
      const channel = panels.get(key)!.channel;
      const measure = () => ({
        sidebarVisible: visible,
        ...(measurements ? { sidebar: { ...measurements, ...filters } } : {}),
      });
      let first = true;
      const project = () => {
        const stage = channel.getSnapshot();
        if (!stage) return;
        const initial = first;
        first = false;
        const request = stageSidebarRequest(stage);
        if (!request) return;
        const id = `${request.revision}:${request.requestedAt ?? ""}`;
        if (applied.get(key) === id) return;
        applied.set(key, id);
        if (!apply || (initial && (stage.sidebarRequestAgeMs ?? Infinity) > 5000)) return;
        apply(request);
        if (request.filterQuery !== undefined || request.groupId !== undefined) onFilter?.(request);
      };
      followed = ref;
      sidebars.set(key, measure);
      const unfollow = channel.subscribe(project);
      project();
      channel.viewport.changed();
      return () => {
        followed = undefined;
        if (sidebars.get(key) === measure) sidebars.delete(key);
        unfollow();
        release();
      };
    },
  };
}

export type StageSidebar = ReturnType<typeof createStageSidebar>;

/** Reports what `measure` finds to the server, for the agent, while the Stage is on screen. */
export function followStageViewport(ref: ScopedThreadRef, measure: () => StageViewport | null) {
  const key = scopedThreadKey(ref);
  viewportMeasures.set(key, measure);
  noteStageViewChange(ref);
  return () => {
    if (viewportMeasures.get(key) === measure) viewportMeasures.delete(key);
  };
}

/** Register while the control is available. Report local changes with noteStageViewChange. */
export function registerStageWindowControl<K extends keyof StageControlBindings>(
  ref: ScopedThreadRef,
  name: K,
  binding: NonNullable<StageControlBindings[K]>,
) {
  const release = followRightPanelStage(ref);
  const panel = panels.get(scopedThreadKey(ref))!;
  const { bindings } = panel.controls;
  bindings[name] = binding;
  panel.channel.viewport.changed();
  return () => {
    if (bindings[name] === binding) {
      delete bindings[name];
      panel.channel.viewport.changed();
    }
    release();
  };
}

export function reportStageWindow(
  ref: ScopedThreadRef,
  sheet: StageWindow["sheet"],
  presentation: ThreadPanelPresentation,
  detailsVisible: boolean,
) {
  const key = scopedThreadKey(ref);
  windows.set(key, sheet);
  const unregister = registerStageWindowControl(ref, "detailsVisible", {
    get: () => detailsVisible,
    set: (visible) => {
      const { setThreadPanelOpen } = useRightPanelStore.getState();
      setThreadPanelOpen(ref, presentation, visible);
      if (!visible)
        setThreadPanelOpen(ref, presentation === "inline" ? "popover" : "inline", false);
    },
  });
  return () => {
    windows.delete(key);
    unregister();
  };
}

export function noteStageViewChange(ref: ScopedThreadRef) {
  panels.get(scopedThreadKey(ref))?.channel.viewport.changed();
}

export function expandFileFold(ref: ScopedThreadRef, path: string, line: number) {
  const channel = panels.get(scopedThreadKey(ref))?.channel;
  const stage = channel?.getSnapshot();
  if (stage && appAtomRegistry.get(stageEnvironment.permissionAtom(ref.environmentId)))
    channel?.update(expandStageFold(stage, path, line));
}

export function selectStageLines(
  ref: ScopedThreadRef,
  path: string,
  range: Omit<StageUserSelection, "path"> | null,
) {
  const channel = panels.get(scopedThreadKey(ref))?.channel;
  const stage = channel?.getSnapshot();
  if (
    !stage ||
    !isStageWorkspacePath(path) ||
    !appAtomRegistry.get(stageEnvironment.permissionAtom(ref.environmentId))
  )
    return;
  const current = stage.selection;
  if (
    range === null
      ? current?.path !== path
      : current?.path === path &&
        current.startLine === range.startLine &&
        current.endLine === range.endLine
  )
    return;
  if (
    range === null ||
    stage.panes.some(({ items }) =>
      items.some((item) => item.kind === "file" && item.path === path),
    )
  ) {
    channel?.update({ selection: range && { path, ...range } });
  }
}

export function rightPanelStagePanes(stage: StageSnapshot, count: number) {
  const visible = stage.panes.slice(0, count);
  const focused = focusedStagePane(stage);
  if (focused && !visible.includes(focused)) visible[visible.length - 1] = focused;
  return visible;
}
