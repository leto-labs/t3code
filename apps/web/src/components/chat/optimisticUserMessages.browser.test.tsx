import { RegistryContext } from "@effect/atom-react";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { ChatMessage } from "../../types";
import {
  pendingSendsAtom,
  serverUserMessages,
  updatePendingSends,
  usePendingSends,
  type ServerUserMessages,
} from "./optimisticUserMessages";

const NOT_LOADED = null;

function sent(id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...extra,
  };
}

/** A thread view as ChatView shows it: the server's rows, then pending sends it does not show. */
function ThreadView(props: {
  readonly threadKey: string;
  readonly server: ServerUserMessages | null;
  readonly serverRows: ReadonlyArray<string>;
}) {
  const pending = usePendingSends(props.threadKey, props.server);
  const rows = [
    ...props.serverRows.map((text) => ({ key: `server:${text}`, text })),
    ...pending.unacknowledgedMessages.map((message) => ({
      key: `pending:${message.id}`,
      text: message.text,
    })),
  ];
  return (
    <ul>
      {rows.map((row) => (
        <li key={row.key}>{row.text}</li>
      ))}
    </ul>
  );
}

// ChatView remounts when the route changes thread, so each thread gets its own instance.
const view = (threadKey: string, server: ServerUserMessages | null, serverRows: string[] = []) => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <ThreadView key={threadKey} threadKey={threadKey} server={server} serverRows={serverRows} />
  </RegistryContext.Provider>
);

function projection(
  input: { readonly message?: ChatMessage; readonly status?: OrchestrationV2Run["status"] } = {},
  committed = new Set<MessageId>(),
) {
  const projection = {
    messages: input.message ? [{ id: input.message.id }] : [],
    runs:
      input.message && input.status
        ? [{ userMessageId: input.message.id, status: input.status, ordinal: 1 }]
        : [],
  };
  return serverUserMessages(projection, committed);
}

it("keeps a send visible across a thread switch until the server's copy replaces it", async () => {
  const threadA = "environment:switch-a";
  const message = sent("message:switch", "Hello from thread A");
  await using screen = await render(view(threadA, NOT_LOADED));
  await act(() => updatePendingSends(threadA, (existing) => [...existing, message]));
  await expect.element(screen.getByText("Hello from thread A")).toBeVisible();

  await screen.rerender(view("environment:switch-b", NOT_LOADED));
  await expect.element(screen.getByText("Hello from thread A")).not.toBeInTheDocument();

  await screen.rerender(view(threadA, NOT_LOADED));
  await expect.element(screen.getByText("Hello from thread A")).toBeVisible();

  await screen.rerender(view(threadA, projection({}, new Set([message.id])), [message.text]));
  expect(screen.getByText("Hello from thread A").elements()).toHaveLength(1);
  expect(appAtomRegistry.get(pendingSendsAtom(threadA)).messages).toEqual([]);
});

it.each(["cancelled-while-away", "failed"] as const)(
  "keeps a queued send visible across a thread switch and retires it when %s",
  async (ending) => {
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const threadA = `environment:queue-a-${ending}`;
    const message = sent("message:queued", "Queued in thread A", {
      inputIntent: "queued_turn",
      attachments: [
        {
          type: "image",
          id: "image:queued",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 1,
          previewUrl: "blob:queued",
        },
      ],
    });
    const queuedOnServer = projection({ message, status: "queued" });
    await using screen = await render(view(threadA, NOT_LOADED));
    await act(() => updatePendingSends(threadA, (existing) => [...existing, message]));
    await screen.rerender(view(threadA, queuedOnServer, [message.text]));
    expect(screen.getByText("Queued in thread A").elements()).toHaveLength(1);

    await screen.rerender(view("environment:queue-b", NOT_LOADED));
    await screen.rerender(view(threadA, NOT_LOADED));
    await expect.element(screen.getByText("Queued in thread A")).toBeVisible();

    if (ending === "failed") {
      await screen.rerender(view(threadA, projection({ message, status: "failed" })));
    }
    await screen.rerender(view(threadA, projection()));
    await expect.element(screen.getByText("Queued in thread A")).not.toBeInTheDocument();
    expect(appAtomRegistry.get(pendingSendsAtom(threadA)).messages).toEqual([]);
    expect(revoke.mock.calls.map(([url]) => url)).toEqual(["blob:queued"]);
  },
);

it.each(["cancelled", "starting"] as const)(
  "acknowledges a %s run on return even if the queue was never projected",
  async (status) => {
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const thread = `environment:skipped-queue-${status}`;
    const message = sent("message:queued", "Send with an attachment", {
      inputIntent: "queued_turn",
      attachments: [
        {
          type: "image",
          id: "image:queued",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 1,
          previewUrl: "blob:queued",
        },
      ],
    });
    await using screen = await render(view(thread, NOT_LOADED));
    await act(() => updatePendingSends(thread, [message]));
    await screen.rerender(view(thread, projection({ message })));
    await expect.element(screen.getByText(message.text)).toBeVisible();

    await screen.rerender(view("environment:other-thread", NOT_LOADED));
    await screen.rerender(view(thread, projection({ message, status })));
    await expect.element(screen.getByText(message.text)).not.toBeInTheDocument();

    if (status === "cancelled") {
      expect(appAtomRegistry.get(pendingSendsAtom(thread)).messages).toEqual([]);
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:queued");
    } else {
      await screen.rerender(view("environment:other-thread", NOT_LOADED));
      await screen.rerender(view(thread, NOT_LOADED));
      await expect.element(screen.getByText(message.text)).not.toBeInTheDocument();
      expect(appAtomRegistry.get(pendingSendsAtom(thread)).messages).toEqual([message]);
      await screen.rerender(view(thread, projection({}, new Set([message.id])), [message.text]));
      expect(screen.getByText(message.text).elements()).toHaveLength(1);
      expect(appAtomRegistry.get(pendingSendsAtom(thread)).handoff).toEqual({
        [message.id]: ["blob:queued"],
      });
      expect(revoke).not.toHaveBeenCalled();
    }
  },
);
