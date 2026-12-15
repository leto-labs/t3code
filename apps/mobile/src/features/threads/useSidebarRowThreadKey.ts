import type { ThreadHierarchy } from "@t3tools/client-runtime/state/thread-hierarchy";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { environmentThreadShells, threadFamilies } from "../../state/threads";

/** Keeps an omitted route's family loaded until the selection changes. */
export function useSidebarRouteFamily(openThreadKey: string | null, missing: boolean) {
  const [mountedKey, setMountedKey] = useState<string | null>(null);
  const next = missing || mountedKey === openThreadKey ? openThreadKey : null;
  if (next !== mountedKey) setMountedKey(next);
  const ref = next === null ? null : parseScopedThreadKey(next);
  useAtomMount(
    ref === null ? NULL_ROW_KEY_ATOM : threadFamilies.mountAtom(ref.environmentId, ref.threadId),
  );
}

const NULL_ROW_KEY_ATOM = Atom.make<string | null>(null);

// Deriving the resolved key inside an atom family avoids subscribing to the full shell list when
// no row is selected (phone portrait) and avoids re-rendering on shell frames that do not change
// the open thread's listed ancestor row.
const sidebarRowThreadKeyAtom = Atom.family((openThreadKey: string) =>
  Atom.make((get): string | null => {
    const openThreadRef = parseScopedThreadKey(openThreadKey);
    if (openThreadRef === null) return openThreadKey;
    const threads = get(environmentThreadShells.quietThreadShellsAtom);
    const rowRef = resolveListedAncestorThreadRef(openThreadRef, threads);
    return scopedThreadKey(rowRef.environmentId, rowRef.threadId);
  }),
);

/** Uses the routed row when listed, with ancestor selection for native subagents and side chats. */
export function useSidebarRowThreadKey(
  openThreadKey: string | null,
  hierarchy: ThreadHierarchy | null,
): string | null {
  const directlyListed = openThreadKey !== null && hierarchy?.rowsByKey.has(openThreadKey);
  const legacyKey = useAtomValue(
    directlyListed || openThreadKey === null
      ? NULL_ROW_KEY_ATOM
      : sidebarRowThreadKeyAtom(openThreadKey),
  );
  return directlyListed ? openThreadKey : legacyKey;
}
