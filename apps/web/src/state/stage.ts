import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createStageEnvironment } from "@t3tools/client-runtime/state/stage";
import {
  expandStageFold,
  focusedStagePane,
  isStageWorkspacePath,
  matchesStageArrangement,
  replaceStagePaneItems,
  settleStagePanes,
  splitStageItem,
  type StageChange,
} from "@t3tools/client-runtime/stage";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type StageItem,
  type StagePane,
  type StageSnapshot,
  type StageUserSelection,
  type StageViewport,
} from "@t3tools/contracts/stage";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "../rightPanelStore";

export const stageEnvironment = createStageEnvironment(connectionAtomRuntime, appAtomRegistry);
const panels = new Map<string, ReturnType<typeof connectRightPanelStage>>();
/** Kept apart from `panels`: a thread's panel can mount before its Stage connects. */
const viewportMeasures = new Map<string, () => StageViewport | null>();
/** Whether the window showing a thread shows the thread list, with or without anything on its Stage. */
const sidebars = new Map<string, () => boolean>();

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
        ...(highlight ? { highlight } : {}),
        ...(surface.highlights ? { highlights: surface.highlights } : {}),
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
  }
}

function connectRightPanelStage(ref: ScopedThreadRef) {
  const key = scopedThreadKey(ref);
  const channel = stageEnvironment.acquire(ref);
  let projecting = false;
  let applyingLocal = false;
  const project = () => {
    const snapshot = channel.getSnapshot();
    if (!snapshot) return;
    projecting = true;
    useRightPanelStore.getState().applyStage(ref, snapshot, !applyingLocal);
    projecting = false;
  };
  const unfollowViewport = channel.viewport.follow(() => {
    if (!appAtomRegistry.get(stageEnvironment.permissionAtom(ref.environmentId))) return null;
    const viewport = channel.getSnapshot()?.panes.length ? viewportMeasures.get(key)?.() : null;
    const sidebarVisible = sidebars.get(key)?.();
    return viewport || sidebarVisible !== undefined
      ? {
          ...(viewport ? { viewport } : {}),
          ...(sidebarVisible === undefined ? {} : { sidebarVisible }),
        }
      : null;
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
          (item.kind !== "html" && item.path !== undefined && !isStageWorkspacePath(item.path))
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
    readers: 0,
    /** Keeps the tab the user is on, which need not be the Stage's. */
    arrange(change: Pick<StageChange, "chatWidthPct" | "rows">) {
      applyingLocal = true;
      channel.update(change);
      applyingLocal = false;
    },
    dispose: () => {
      unfollowPanel();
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

export function arrangeStage(
  ref: ScopedThreadRef,
  change: Pick<StageChange, "chatWidthPct" | "rows">,
) {
  panels.get(scopedThreadKey(ref))?.arrange(change);
}

/**
 * Lets the open thread's Stage show and hide the app's thread list, and tells the agent whether it
 * is shown. The list is the user's and all threads share it, so it changes only when a Stage newly
 * asks, never because a thread was opened.
 */
export function createStageSidebar(setOpen: (open: boolean) => void) {
  let visible = true;
  let followed: ScopedThreadRef | undefined;
  return {
    /** The list was shown or hidden, by hand or by `setOpen`. */
    changed(next: boolean) {
      visible = next;
      if (followed) noteStageViewChange(followed);
    },
    follow(ref: ScopedThreadRef, takesRequests: boolean) {
      const key = scopedThreadKey(ref);
      const release = followRightPanelStage(ref);
      const channel = panels.get(key)!.channel;
      const isVisible = () => visible;
      let seen: { readonly request: number | undefined } | undefined;
      const project = () => {
        const stage = channel.getSnapshot();
        if (!stage) return;
        const request = stage.sidebarRequest;
        const isNew = seen !== undefined && request?.revision !== seen.request;
        seen = { request: request?.revision };
        if (isNew && request && takesRequests) setOpen(request.visible);
      };
      followed = ref;
      sidebars.set(key, isVisible);
      const unfollow = channel.subscribe(project);
      project();
      channel.viewport.changed();
      return () => {
        followed = undefined;
        if (sidebars.get(key) === isVisible) sidebars.delete(key);
        unfollow();
        release();
      };
    },
  };
}

/** Reports what `measure` finds to the server, for the agent, while the Stage is on screen. */
export function followStageViewport(ref: ScopedThreadRef, measure: () => StageViewport | null) {
  const key = scopedThreadKey(ref);
  viewportMeasures.set(key, measure);
  noteStageViewChange(ref);
  return () => {
    if (viewportMeasures.get(key) === measure) viewportMeasures.delete(key);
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
