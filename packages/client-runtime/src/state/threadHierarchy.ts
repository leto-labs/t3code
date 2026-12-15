import { isListedThreadLineage, type EnvironmentId } from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

import { scopedThreadKey } from "../environment/scoped.ts";
import { threadKey } from "./entities.ts";
import {
  resolveThreadParent,
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "./models.ts";
import { movedThreadCopyKeys } from "./threadShell.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";

type Thread = EnvironmentThreadShell;
type ParentRef = { readonly threadId: Thread["id"]; readonly environmentId?: EnvironmentId };

export interface ThreadHierarchyRollup {
  readonly descendantCount: number;
  readonly blockedCount: number;
  readonly activeCount: number;
  readonly unreadCount: number;
  readonly hasBlocked: boolean;
  readonly hasActive: boolean;
  readonly hasUnread: boolean;
}

export interface ThreadHierarchyRow {
  readonly key: string;
  readonly thread: Thread;
  readonly depth: 0 | 1 | 2;
  readonly parentKey: string | null;
  readonly rootKey: string;
  readonly children: readonly ThreadHierarchyRow[];
  readonly rollup: ThreadHierarchyRollup;
  readonly fallbackParentTitle: string | undefined;
}

export interface ThreadHierarchy {
  readonly roots: readonly Thread[];
  readonly rowsByKey: ReadonlyMap<string, ThreadHierarchyRow>;
}

const keyOf = (thread: Thread) =>
  scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id });

const parentKeyOf = (thread: Thread, parent: ParentRef) =>
  scopedThreadKey({
    environmentId: parent.environmentId ?? thread.environmentId,
    threadId: parent.threadId,
  });

function rollupChildren(children: readonly ThreadHierarchyRow[]): ThreadHierarchyRollup {
  let descendantCount = 0;
  let blockedCount = 0;
  let activeCount = 0;
  let unreadCount = 0;
  for (const { thread, children: nested, rollup } of children) {
    const request = thread.pendingSubagentRequest;
    const inheritedRequest =
      request != null &&
      !nested.some(({ thread: child }) => {
        const reportsToThread =
          child.environmentId === thread.environmentId
            ? child.lineage.relationshipToParent === "subagent" &&
              child.lineage.parentThreadId === thread.id
            : child.delegatedFrom?.environmentId === thread.environmentId &&
              child.delegatedFrom.threadId === thread.id;
        return (
          reportsToThread &&
          (child.pendingSubagentRequest === request ||
            (request === "approval" ? child.hasPendingApprovals : child.hasPendingUserInput))
        );
      });
    const blocked =
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.hasActionableProposedPlan ||
      (thread.pendingGuestMessageCount ?? 0) > 0 ||
      inheritedRequest;
    const active =
      (!blocked &&
        request == null &&
        !thread.blockedOnThreadWait &&
        threadRuntimeIsActive(thread.runtime)) ||
      thread.pendingBackgroundTasks.length > 0;
    descendantCount += 1 + rollup.descendantCount;
    blockedCount += Number(blocked) + rollup.blockedCount;
    activeCount += Number(active) + rollup.activeCount;
    unreadCount += Number(hasUnseenCompletion(thread)) + rollup.unreadCount;
  }
  return {
    descendantCount,
    blockedCount,
    activeCount,
    unreadCount,
    hasBlocked: blockedCount > 0,
    hasActive: activeCount > 0,
    hasUnread: unreadCount > 0,
  };
}

/** Builds a scoped forest in input order. Section and sibling ordering belong to the list. */
export function buildThreadHierarchy(
  threads: readonly Thread[],
  options: {
    readonly environmentId?: EnvironmentId | null;
    readonly scopedProjectKeys?: ReadonlySet<string> | null;
    readonly connectedEnvironmentIds?: ReadonlySet<EnvironmentId>;
    readonly delegatedUnderParent?: ReadonlySet<string>;
  } = {},
): ThreadHierarchy {
  const { environmentId, scopedProjectKeys, connectedEnvironmentIds, delegatedUnderParent } =
    options;
  const scoped = new Map<string, Thread>();
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      (environmentId != null && thread.environmentId !== environmentId) ||
      (scopedProjectKeys != null &&
        !scopedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`)) ||
      (thread.managedParent === undefined && !isListedThreadLineage(thread.lineage))
    )
      continue;
    const key = keyOf(thread);
    if (!scoped.has(key)) scoped.set(key, thread);
  }

  const visibleParentKey = (key: string, thread: Thread, parent: ParentRef) => {
    const parentKey = parentKeyOf(thread, parent);
    if (
      parentKey !== key &&
      scoped.has(parentKey) &&
      (parent.environmentId === undefined ||
        parent.environmentId === thread.environmentId ||
        connectedEnvironmentIds === undefined ||
        connectedEnvironmentIds.has(parent.environmentId))
    )
      return parentKey;
    return undefined;
  };
  const managedParentKeys = () => {
    const parents = new Set<string>();
    for (const [key, thread] of scoped) {
      if (thread.managedParent === undefined) continue;
      const parentKey = visibleParentKey(key, thread, thread.managedParent);
      if (parentKey !== undefined) parents.add(parentKey);
    }
    return parents;
  };
  const removeLegacyDelegates = (parents: ReadonlySet<string>) => {
    if (!delegatedUnderParent?.size) return;
    for (const [key, thread] of scoped) {
      if (
        thread.managedParent === undefined &&
        delegatedUnderParent.has(
          threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        ) &&
        !parents.has(key)
      )
        scoped.delete(key);
    }
  };
  removeLegacyDelegates(managedParentKeys());
  const movedCopies = movedThreadCopyKeys(scoped.values());
  if (movedCopies.size > 0) {
    for (const [key, thread] of scoped) {
      if (
        movedCopies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))
      ) {
        scoped.delete(key);
      }
    }
  }
  const parentsWithWorkers = managedParentKeys();
  removeLegacyDelegates(parentsWithWorkers);

  const childrenByParent = new Map<string, string[]>();
  const parentByChild = new Map<string, string>();
  for (const [key, thread] of scoped) {
    const lineageParent = thread.lineage.parentThreadId;
    const parents =
      thread.managedParent !== undefined
        ? [thread.managedParent]
        : parentsWithWorkers.has(key)
          ? [
              thread.launchedBy,
              thread.delegatedFrom,
              lineageParent === null ? null : { threadId: lineageParent },
            ]
          : [];
    for (const parent of parents) {
      if (parent == null) continue;
      const parentKey = visibleParentKey(key, thread, parent);
      if (parentKey === undefined) continue;
      parentByChild.set(key, parentKey);
      const siblings = childrenByParent.get(parentKey);
      if (siblings === undefined) childrenByParent.set(parentKey, [key]);
      else siblings.push(key);
      break;
    }
  }

  const roots: Thread[] = [];
  const rowsByKey = new Map<string, ThreadHierarchyRow>();
  const visited = new Set<string>();
  function visit(key: string, depth: 0 | 1 | 2, parentKey: string | null, rootKey: string) {
    visited.add(key);
    const thread = scoped.get(key)!;
    const children: ThreadHierarchyRow[] = [];
    if (depth !== 2) {
      for (const childKey of childrenByParent.get(key) ?? []) {
        if (visited.has(childKey)) continue;
        if (depth === 1 && scoped.get(childKey)?.managedParent === undefined) continue;
        children.push(visit(childKey, depth === 0 ? 1 : 2, key, rootKey));
      }
    }
    const row: ThreadHierarchyRow = {
      key,
      thread,
      depth,
      parentKey,
      rootKey,
      children,
      rollup: rollupChildren(children),
      fallbackParentTitle:
        depth === 0 && thread.managedParent !== undefined
          ? resolveThreadParent(thread.environmentId, thread)?.title
          : undefined,
    };
    rowsByKey.set(key, row);
    return row;
  }

  for (const key of scoped.keys()) {
    if (!parentByChild.has(key)) visit(key, 0, null, key);
  }
  // Depth overflow and cyclic components still have an entry point.
  for (const key of scoped.keys()) {
    if (!visited.has(key)) visit(key, 0, null, key);
    const row = rowsByKey.get(key)!;
    if (row.depth === 0) roots.push(row.thread);
  }
  return { roots, rowsByKey };
}

export function revealThreadHierarchyAncestors(
  hierarchy: ThreadHierarchy,
  selectedKey: string | null,
): ReadonlySet<string> {
  const revealed = new Set<string>();
  let row = selectedKey === null ? undefined : hierarchy.rowsByKey.get(selectedKey);
  while (row?.parentKey != null) {
    revealed.add(row.parentKey);
    row = hierarchy.rowsByKey.get(row.parentKey);
  }
  return revealed;
}

export function threadHierarchyRowIsExpanded(
  row: ThreadHierarchyRow,
  collapsedKeys: ReadonlySet<string>,
  revealedKeys: ReadonlySet<string>,
): boolean {
  return row.children.length > 0 && (!collapsedKeys.has(row.key) || revealedKeys.has(row.key));
}

export function threadHierarchyDisclosureLabel(
  expanded: boolean,
  title: string,
  resolve: M,
): string {
  return expanded
    ? resolve(msg`Collapse threads under ${{ title }}`)
    : resolve(msg`Expand threads under ${{ title }}`);
}

export function threadHierarchyParentLabel(title: string, resolve: M): string {
  return resolve(msg`Subagent of ${{ title }}`);
}

export function threadHierarchyRollupCue(rollup: ThreadHierarchyRollup, resolve: M) {
  if (rollup.hasBlocked) {
    const count = rollup.blockedCount;
    return { kind: "blocked", count, label: resolve(msg`Blocked threads: ${{ count }}`) } as const;
  }
  if (rollup.hasActive) {
    const count = rollup.activeCount;
    return { kind: "active", count, label: resolve(msg`Active threads: ${{ count }}`) } as const;
  }
  if (rollup.hasUnread) {
    const count = rollup.unreadCount;
    return { kind: "unread", count, label: resolve(msg`Unread threads: ${{ count }}`) } as const;
  }
  return null;
}
