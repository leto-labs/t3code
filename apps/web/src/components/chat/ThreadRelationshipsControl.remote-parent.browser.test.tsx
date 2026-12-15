import {
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";

import { render, type Screen } from "../../../test/render";

const { read, toast, state } = vi.hoisted(() => ({
  read: vi.fn<(input: unknown) => Promise<unknown>>(),
  toast: vi.fn(),
  state: { liveTitle: undefined as string | undefined },
}));

const childEnvironmentId = EnvironmentId.make("child-environment");
const childThreadId = ThreadId.make("child-thread");
const parentEnvironmentId = EnvironmentId.make("parent-environment");
const parentThreadId = ThreadId.make("mcp:remote-epic");
// The panel reads only identity, lineage and delegation from the current thread.
const child = {
  id: childThreadId,
  title: "Child",
  lineage: { rootThreadId: childThreadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  managedParent: {
    environmentId: parentEnvironmentId,
    threadId: parentThreadId,
    title: "Parent at launch",
  },
  delegatedFrom: {
    environmentId: parentEnvironmentId,
    threadId: parentThreadId,
    title: parentThreadId,
  },
} as Partial<OrchestrationV2ThreadShell> as OrchestrationV2ThreadShell;

vi.mock(import("../../state/orchestration"), async (original) => {
  const Effect = await import("effect/Effect");
  type Reply =
    | { readonly _tag: "Success"; readonly value: unknown }
    | { readonly _tag: "Failure"; readonly cause: Cause.Cause<Error> };
  return {
    ...(await original()),
    threadTitlesRead: {
      label: "thread-titles-read",
      run: (_registry: unknown, input: unknown) =>
        Effect.promise(() => read(input) as Promise<Reply>).pipe(
          Effect.flatMap((reply) =>
            reply._tag === "Success" ? Effect.succeed(reply.value) : Effect.failCause(reply.cause),
          ),
        ),
    } as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadProjection: () => null,
  useThreadRelationshipShells: () => [child],
  useQuietThreadShell: ((ref: ScopedThreadRef | null) =>
    ref?.environmentId === parentEnvironmentId &&
    ref.threadId === parentThreadId &&
    state.liveTitle !== undefined
      ? { title: state.liveTitle }
      : null) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({ label: "Linked" })) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const empty = Atom.make([]);
  const children = Atom.make(() => [
    {
      environmentId: childEnvironmentId,
      threadId: childThreadId,
      title: child.title,
      active: false,
    },
  ]);
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      childAgentThreadsAtom: (ref) =>
        ref.environmentId === parentEnvironmentId ? children : empty,
    },
  };
});

import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const childPath = `/${childEnvironmentId}/${childThreadId}`;
const parentPath = `/${parentEnvironmentId}/${encodeURIComponent(parentThreadId)}`;

const live = { _tag: "Success", value: { [parentThreadId]: "Parent" } };

// Renders the child's panel; each read of its parent answers with the next of `replies`.
function renderChild(...replies: ReadonlyArray<unknown>) {
  read.mockReset();
  for (const reply of replies) read.mockImplementationOnce(async () => reply);
  toast.mockReset();
  return render(
    <ThreadRelationshipsPanel
      environmentId={childEnvironmentId}
      threadId={childThreadId}
      showLineage
      showSideChats={false}
    />,
    { router: childPath },
  );
}

const parentRow = (screen: Screen) => screen.getByRole("button", { name: /Parent/ });

it("opens a silent child from the parent with no subagent turn items", async () => {
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={parentEnvironmentId}
      threadId={child.delegatedFrom!.threadId}
      showLineage
      showSideChats={false}
    />,
    { router: parentPath },
  );
  await screen.getByRole("button", { name: "Child", exact: true }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(childPath));
});

it("opens a remote parent this client has not loaded", async () => {
  await using screen = await renderChild(live);
  await parentRow(screen).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(parentPath));
  expect(toast).not.toHaveBeenCalled();
});

it("uses the stored title for an absent remote parent, then shows its live rename", async () => {
  await using absent = await renderChild();
  await expect.element(absent.getByText("Parent at launch", { exact: true })).toBeVisible();
  expect(absent.container.textContent).not.toContain(parentThreadId);
  state.liveTitle = "Renamed remote epic";
  try {
    await using connected = await renderChild();
    await expect.element(connected.getByText("Renamed remote epic", { exact: true })).toBeVisible();
    expect(connected.container.textContent).not.toContain("Parent at launch");
  } finally {
    state.liveTitle = undefined;
  }
});
