import appCss from "~/index.css?inline";
import { useDiffPanelStore } from "~/diffPanelStore";
import * as Queue from "effect/Queue";
import type {
  StageActionRequest,
  StageActionReply,
  StageSnapshot,
  StageSyncInput,
} from "@t3tools/contracts/stage";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { liveVoiceKey, type LiveVoiceCallView } from "@t3tools/client-runtime/live-voice";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AssetCreateUrlInput } from "@t3tools/contracts/assets";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import type {
  LiveVoiceConfigureInput,
  LiveVoiceEvent,
  LiveVoiceStartInput,
} from "@t3tools/contracts/liveVoice";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import type { StreamingVoiceCommand, StreamingVoiceEvent } from "@t3tools/contracts/streamingVoice";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { htmlRenderScrollMessage, injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";

// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import appStyles from "~/index.css?inline";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assetEnvironment } from "~/state/assets";
import { environmentThreadDetails } from "~/state/threads";
import {
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { startWorkspaceFocusIn } from "~/lib/workspaceFocus";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { draftSendState } from "~/components/chat/chatViewSend";
import { STREAMING_VOICE_MICROPHONE } from "~/speech/streamingVoiceAudio";
import { liveVoiceCalls, setCallComposerHidden } from "~/state/liveVoice";
import { setLiveVoiceCaptionsSize } from "~/state/liveVoiceCaptions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("send after leaving");
  await userEvent.keyboard("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
  await expect.element(editor).toHaveTextContent("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("combobox", { name: "render" }));
    await userEvent.click(page.getByRole("option", { name: /docs\s*On / }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

let fakeCalls = 0;
/** Puts this client's call on a thread into any state, until disposed. */
function fakeLiveVoiceCall(threadId: ThreadId) {
  const target = { environmentId: ENVIRONMENT_ID, threadId };
  const listeners = new Set<() => void>();
  const stack = new DisposableStack();
  const snapshot = stack.use(
    vi.spyOn(liveVoiceCalls, "getSnapshot").mockReturnValue(new Map<string, LiveVoiceCallView>()),
  );
  const key = liveVoiceKey(ENVIRONMENT_ID, threadId);
  const id = `call-${++fakeCalls}`;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  stack.use(
    vi.spyOn(liveVoiceCalls, "subscribe").mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  );
  return {
    target,
    sendText: stack.use(vi.spyOn(liveVoiceCalls, "sendText").mockResolvedValue(undefined)),
    setHeld: stack.use(vi.spyOn(liveVoiceCalls, "setHeld").mockReturnValue(undefined)),
    show: (view: Partial<LiveVoiceCallView> | null) =>
      act(() => {
        snapshot.mockReturnValue(
          view === null
            ? new Map()
            : new Map([
                [
                  key,
                  {
                    id,
                    state: "active",
                    providerInstanceId: null,
                    reconnecting: false,
                    microphoneMuted: false,
                    ...view,
                  },
                ],
              ]),
        );
        notify();
      }),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it("keeps live calls and composer recordings from starting over each other", async () => {
  const thread = threadWithHistory("thread-voice-controls", 1);
  using _environment = installFakeEnvironment([thread], {
    providers: [
      {
        ...CODEX_PROVIDER,
        models: CODEX_PROVIDER.models.map((model) => ({ ...model, supportsAudioInput: true })),
      },
    ],
  });
  const rawAudioKey = "t3code:voice-raw-audio:v1";
  const getItem = Storage.prototype.getItem;
  using _rawAudio = vi.spyOn(localStorage, "getItem").mockImplementation(function (
    this: Storage,
    key,
  ) {
    return key === rawAudioKey ? "true" : getItem.call(this, key);
  });
  const context = new AudioContext();
  await using _audio = { [Symbol.asyncDispose]: () => context.close() };
  const stream = context.createMediaStreamDestination().stream;
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(stream);
  using liveCall = fakeLiveVoiceCall(thread.id);

  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () =>
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
      voiceShortcutMode: "toggle",
    }),
  );
  using startCall = vi.spyOn(liveVoiceCalls, "start").mockResolvedValue(undefined);
  const mic = screen.getByRole("button", { name: "Record audio" });
  const call = screen.getByRole("button", { name: "Start call" });
  const editor = screen.getByTestId("composer-editor");
  await expect.element(mic).toBeEnabled();
  await expect.element(call).toBeEnabled();
  // The call, then the mic, right before Send.
  const send = screen.getByRole("button", { name: "Submit message" });
  await expect.element(send).toBeVisible();
  const footer = send.element().closest('[data-chat-composer-actions="right"]')!;
  expect(Array.from(footer.querySelectorAll("button")).slice(-3)).toEqual([
    call.element(),
    mic.element(),
    send.element(),
  ]);
  await userEvent.click(editor);
  const pressDictation = () => {
    const mac = /Mac/i.test(navigator.platform);
    return editor.element().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "D",
        code: "KeyD",
        ctrlKey: !mac,
        metaKey: mac,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  };

  for (const state of ["starting", "active"] as const) {
    await liveCall.show({ state });
    await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();
    await expect.element(mic).not.toBeInTheDocument();
    expect(pressDictation()).toBe(true);
    expect(microphone).not.toHaveBeenCalled();
  }

  await liveCall.show(null);
  await expect.element(mic).toBeEnabled();
  expect(pressDictation()).toBe(false);
  try {
    await expect.element(screen.getByRole("button", { name: "Stop voice input" })).toBeVisible();
    expect(microphone).toHaveBeenCalledOnce();
    await expect
      .element(call)
      .toHaveAccessibleDescription("Finish the recording before starting a call");
    await expect.element(call).toHaveAttribute("aria-disabled", "true");
    (call.element() as HTMLButtonElement).click();
    expect(startCall).not.toHaveBeenCalled();
  } finally {
    await userEvent.keyboard("{Escape}");
  }
  await expect.element(call).toBeEnabled();
});

function installAppStyles() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("jumps to a virtual chat message and returns a screenshot only when requested", async () => {
  using _style = installAppStyles();
  const thread = threadWithHistory("chat-navigation", 36);
  using _environment = installFakeEnvironment([thread]);
  let actions: Queue.Enqueue<StageActionRequest> | undefined;
  const replies: StageActionReply[] = [];
  using _actions = answerRpc(WS_METHODS.subscribeStageActions, () =>
    Stream.callback<StageActionRequest>((queue) =>
      Effect.sync(() => {
        actions = queue;
      }),
    ),
  );
  using _reply = answerRpc(WS_METHODS.stageReply, (input: StageActionReply) => {
    replies.push(input);
    return Effect.void;
  });
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(screen.getByText("chat-navigation: question 35")).toBeVisible();
  await vi.waitFor(() => expect(actions).toBeDefined());
  expect(replies).toEqual([]);
  const messageId = "chat-navigation-user-5";
  Queue.offerUnsafe(actions!, {
    requestId: "jump",
    action: { kind: "navigate", target: { messageId } },
  });
  await vi.waitFor(() =>
    expect(replies[0]).toMatchObject({
      threadId: thread.id,
      requestId: "jump",
      result: { kind: "jump", messageId, snippet: expect.stringContaining("question 5") },
    }),
  );
  const row = document.querySelector(`[data-message-id="${messageId}"]`)!.getBoundingClientRect();
  expect(row.top).toBeGreaterThanOrEqual(0);
  expect(row.bottom).toBeLessThan(window.innerHeight);
  Queue.offerUnsafe(actions!, {
    requestId: "capture",
    action: { kind: "screenshot", target: { scope: "window" } },
  });
  await vi.waitFor(() => expect(replies[1]?.result.kind).toBe("screenshot"), { timeout: 8000 });
  const result = replies[1]!.result;
  if (result.kind !== "screenshot") throw new Error("Missing capture");
  const image = new Image();
  image.src = "data:image/jpeg;base64," + result.screenshot.data;
  await image.decode();
  expect(image.naturalWidth).toBe(result.screenshot.width);
  expect(image.naturalHeight).toBe(result.screenshot.height);
  expect(result.screenshot.data.length).toBeLessThanOrEqual(524288);
  Queue.offerUnsafe(actions!, {
    requestId: "scroll",
    action: { kind: "navigate", target: { direction: "bottom", pages: 1 } },
  });
  await vi.waitFor(() =>
    expect(replies[2]?.result).toEqual({ kind: "scroll", direction: "bottom" }),
  );
  await expect.element(screen.getByText("chat-navigation: question 35")).toBeVisible();
  const viewport = document.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  const end = viewport.scrollTop;
  Queue.offerUnsafe(actions!, {
    requestId: "up",
    action: { kind: "navigate", target: { direction: "up", pages: 0.5 } },
  });
  await vi.waitFor(() => {
    expect(replies[3]?.result).toEqual({ kind: "scroll", direction: "up" });
    expect(viewport.scrollTop).toBeLessThan(end);
  });
});

const stagePane = (paneIndex: StageSnapshot["activePane"]): StageSnapshot["panes"][number] => {
  const artifactId = `page-${paneIndex}`;
  const id = `html:${artifactId}`;
  const item = { id, kind: "html", artifactId, title: `Stage page ${paneIndex}` } as const;
  return { paneIndex, activeItemId: id, items: [item] };
};

/** A thread's Stage on the server, which the app changes by syncing and `agent` changes directly. */
function serveStage(initial: Pick<StageSnapshot, "threadId" | "activePane" | "panes">) {
  let stage: StageSnapshot = {
    ...initial,
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    layout: "split",
    selection: null,
    chatWidthPct: null,
  };
  let sidebarVisible: boolean | undefined;
  let sidebarReport: StageSyncInput["sidebar"];
  let shownIn: Pick<StageSyncInput, "window" | "onCall"> = {};
  let subscriber: ReadableStreamDefaultController<StageSnapshot> | undefined;
  const viewports: Array<NonNullable<StageSyncInput["viewport"]>> = [];
  const change = (next: Partial<StageSnapshot>) => {
    stage = { ...stage, ...next, revision: stage.revision + 1 } as StageSnapshot;
    return stage;
  };
  const rpcs = new DisposableStack();
  rpcs.use(
    answerRpc(WS_METHODS.subscribeStage, () =>
      Stream.fromReadableStream({
        evaluate: () =>
          new ReadableStream<StageSnapshot>({
            start: (controller) => {
              subscriber = controller;
              controller.enqueue(stage);
            },
          }),
        onError: (cause) => cause,
      }),
    ),
  );
  rpcs.use(
    answerRpc(
      WS_METHODS.stageSync,
      ({
        viewport,
        sidebarVisible: shown,
        sidebar,
        window: reported,
        onCall,
        baseRevision: _,
        threadId,
        ...input
      }: StageSyncInput) => {
        if (viewport) viewports.push(viewport);
        if (sidebar) sidebarReport = sidebar;
        if (reported) shownIn = { window: reported, onCall };
        if (threadId === initial.threadId) sidebarVisible = shown ?? sidebarVisible;
        return Effect.succeed(
          Object.keys(input).length > 0 ? change(input as Partial<StageSnapshot>) : stage,
        );
      },
    ),
  );
  return {
    viewports,
    current: () => stage,
    /** As the client last reported it. */
    sidebar: () => sidebarVisible,
    sidebarReport: () => sidebarReport,
    /** How the client last said it shows the Stage. */
    shownIn: () => [shownIn.window?.sheet, shownIn.onCall],
    controls: () => shownIn.window,
    /** An agent's request for the window that last reported. */
    askWindow: (name: "composerVisible" | "captions", value: unknown) => {
      const revision = stage.revision + 1;
      const windowId = shownIn.window!.windowId!;
      subscriber?.enqueue(
        change({ windowRequest: { windowId, revision, [name]: { value, revision } } }),
      );
    },
    agent: (next: Partial<StageSnapshot>) => subscriber?.enqueue(change(next)),
    askSidebar: (
      request: boolean | Omit<NonNullable<StageSnapshot["sidebarControls"]>, "revision">,
      sidebarRequestAgeMs = 1000,
    ) => {
      const controls = {
        ...(typeof request === "boolean" ? { visible: request } : request),
        revision: stage.revision + 1,
        requestedAt: "2001-01-01T00:00:00.000Z",
      };
      const updated = change({
        sidebarRequestAgeMs,
        sidebarRequest:
          controls.visible === undefined ? undefined : { ...controls, visible: controls.visible },
        sidebarControls: controls.visible === undefined ? controls : undefined,
      });
      subscriber?.enqueue(updated);
    },
    [Symbol.dispose]: () => rpcs.dispose(),
  };
}

const restoredViewport = () => {
  const { innerWidth, innerHeight } = window;
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
};

it("shows an agent's Stage panes in a grid, folding the overflow into tabs on a phone", async () => {
  const thread = threadWithHistory("thread-shared-stage", 1);
  using _environment = installFakeEnvironment([thread]);
  using server = serveStage({
    threadId: thread.id,
    activePane: 3,
    panes: ([1, 2, 3] as const).map(stagePane),
  });
  await using _viewport = restoredViewport();
  await page.viewport(1650, 900);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect
    .element(screen.getByRole("button", { name: "Stage page 3", exact: true }))
    .toBeVisible();
  const panes = () => [
    ...document.querySelectorAll<HTMLElement>("[data-stage-pane-split] > section"),
  ];
  const grid = () => ({
    panes: panes().length,
    columns: new Set(panes().map(({ style }) => style.gridColumnStart)).size,
    rows: new Set(panes().map(({ style }) => style.gridRowStart)).size,
  });
  expect(grid()).toEqual({ panes: 3, columns: 3, rows: 1 });

  await screen.getByRole("button", { name: "Put Stage panes in two rows" }).click();
  await vi.waitFor(() => expect(server.current().rows).toBe(2));
  expect(grid()).toEqual({ panes: 3, columns: 2, rows: 2 });
  await screen.getByRole("button", { name: "Put Stage panes in one row" }).click();
  await vi.waitFor(() => expect(server.current().rows).toBe(1));

  server.agent({ layout: "stage", panes: ([1, 2, 3, 4] as const).map(stagePane) });
  await vi.waitFor(() => expect(grid()).toEqual({ panes: 4, columns: 4, rows: 1 }));
  server.agent({ rows: 2, panes: ([1, 2, 3, 4, 5, 6, 7, 8] as const).map(stagePane) });
  await vi.waitFor(() => expect(grid()).toEqual({ panes: 8, columns: 4, rows: 2 }));

  server.agent({
    rows: 4,
    panes: ([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16] as const).map(stagePane),
  });
  await vi.waitFor(() => expect(grid()).toEqual({ panes: 16, columns: 4, rows: 4 }));
  server.agent({ rows: 3, panes: ([1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const).map(stagePane) });
  await vi.waitFor(() => expect(grid()).toEqual({ panes: 10, columns: 4, rows: 3 }));
  server.agent({ layout: "split", rows: 1, panes: ([1, 2, 3] as const).map(stagePane) });
  await page.viewport(1280, 900);
  await vi.waitFor(() => expect(grid()).toEqual({ panes: 2, columns: 2, rows: 1 }));
  await page.viewport(650, 860);
  await expect.element(page.getByRole("dialog", { name: "Workspace panel" })).toBeVisible();
  expect(panes()).toHaveLength(1);
  await expect
    .element(page.getByRole("button", { name: "Stage page 1", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stage page 3", exact: true }))
    .toBeVisible();
});

it("scrolls what each Stage pane shows by a page, and says when there is no more", async () => {
  using _style = installAppStyles();
  const thread = threadWithHistory("stage-pane-scroll", 12);
  using _environment = installFakeEnvironment([thread]);
  let actions: Queue.Enqueue<StageActionRequest> | undefined;
  const replies = new Map<string, StageActionReply["result"]>();
  using _actions = answerRpc(WS_METHODS.subscribeStageActions, () =>
    Stream.callback<StageActionRequest>((queue) =>
      Effect.sync(() => {
        actions = queue;
      }),
    ),
  );
  using _reply = answerRpc(WS_METHODS.stageReply, ({ requestId, result }: StageActionReply) => {
    replies.set(requestId, result);
    return Effect.void;
  });
  // Cells of several lines, so a row is taller than the table counts it.
  const contents = Array.from({ length: 400 }, (_, i) => `row ${i},"a\nb\nc"`).join("\n");
  using _file = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "wall.csv",
      contents,
      byteLength: contents.length,
      truncated: false,
    }),
  );
  const added = Array.from({ length: 40 }, (_, i) => `+line ${i}\n`).join("");
  const patch = Array.from({ length: 12 }, (_, i) => `file-${i}.txt`).map(
    (path) =>
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,40 @@\n${added}`,
  );
  const source: ReviewDiffPreviewSource = {
    id: "branch",
    kind: "branch-range",
    title: "Changes",
    baseRef: "main",
    headRef: "HEAD",
    diff: patch.join(""),
    diffHash: "diff",
    truncated: false,
  };
  using _diff = answerRpc(WS_METHODS.reviewGetDiffPreview, () =>
    Effect.succeed({ cwd: "/project", generatedAt: DateTime.makeUnsafe(0), sources: [source] }),
  );
  const html = injectHtmlRenderBootstrap(`<!doctype html><html><body>
    <div style="height:3000px">Long page</div>
    <script>
      addEventListener("scroll", () => parent.postMessage({ pageAt: scrollY }, "*"));
      // Not from the app around it, so nothing may come of it.
      postMessage(${JSON.stringify(htmlRenderScrollMessage("own", { direction: "down", pages: 1 }))}, "*");
    </script>
  </body></html><!--`);
  // Not a blob, whose URL takes no parameters. Here they end up in the comment.
  const relativeUrl = `data:text/html,${encodeURIComponent(html)}`;
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl, expiresAt: 4_102_444_800_000 }),
  );
  const pageAt = vi.fn();
  using _listener = (() => {
    const listen = ({ data }: MessageEvent) => data?.pageAt !== undefined && pageAt(data.pageAt);
    window.addEventListener("message", listen);
    return { [Symbol.dispose]: () => window.removeEventListener("message", listen) };
  })();
  const flow = Array.from({ length: 24 }, (_, i) => `N${i} --> N${i + 1}`).join("\n");
  const items = [
    { id: "file:wall.csv", kind: "file", path: "wall.csv" },
    { id: "diff", kind: "diff" },
    { id: "diagram", kind: "diagram", source: `flowchart TD\n${flow}` },
    { id: "html:page", kind: "html", artifactId: "page", title: "Page" },
  ] as const;
  using server = serveStage({
    threadId: thread.id,
    activePane: 1,
    panes: items.map((item, index) => ({
      paneIndex: (index + 1) as StageSnapshot["activePane"],
      activeItemId: item.id,
      items: [item],
    })),
  });
  await using _viewport = restoredViewport();
  await page.viewport(1600, 1000);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await vi.waitFor(() => expect(document.querySelector("[data-stage-pane]")).not.toBeNull());
  server.agent({ layout: "stage", rows: 2 });
  await app.getByRole("button", { name: "Expand all files" }).click();
  let asked = 0;
  const scroll = async (
    pane: StageSnapshot["activePane"],
    direction: "up" | "down" | "top" | "bottom",
  ) => {
    const requestId = `scroll-${++asked}`;
    const target = { direction, pages: 1, pane };
    Queue.offerUnsafe(actions!, { requestId, action: { kind: "navigate", target } });
    return await vi.waitFor(() => {
      const result = replies.get(requestId);
      expect(result).toBeDefined();
      return result;
    });
  };
  const scrollerOf = (pane: number, selector: string) =>
    document.querySelector<HTMLElement>(`[data-stage-pane="${pane}"] ${selector}`)!;
  const scrollers = [
    () => scrollerOf(1, '[data-preview-row="1"]')?.closest<HTMLElement>("[tabindex]"),
    () => scrollerOf(2, ".diff-render-surface"),
    () => scrollerOf(3, "[data-stage-diagram-view]"),
  ];
  await vi.waitFor(
    () => {
      for (const scroller of scrollers) {
        const { clientHeight = 0, scrollHeight = 0 } = scroller() ?? {};
        expect(scrollHeight).toBeGreaterThan(clientHeight * 2);
      }
      expect(scrollerOf(4, "[data-html-render-loaded]")).not.toBeNull();
      expect(actions).toBeDefined();
    },
    { timeout: 10_000 },
  );
  const chat = document.querySelector<HTMLElement>(".messages-timeline-scroll");
  const chatAt = chat?.scrollTop;
  for (const [index, scroller] of scrollers.entries()) {
    const pane = (index + 1) as 1 | 2 | 3;
    // A call's pill, or the button that starts one, floats over the end of the lowest panes.
    const covered = Number.parseFloat(getComputedStyle(scroller()!).scrollPaddingBottom) || 0;
    const clientHeight = scroller()!.clientHeight - covered;
    expect(await scroll(pane, "up")).toEqual({ kind: "error", reason: "at-end" });
    expect(await scroll(pane, "down")).toEqual({ kind: "scroll", direction: "down", pane });
    // The table moves by fewer pixels, since its rows are taller than those it counts.
    const [least, most] = pane === 1 ? [40, 150] : [clientHeight - 74, clientHeight - 70];
    await vi.waitFor(() => {
      expect(scroller()!.scrollTop).toBeGreaterThan(least!);
      expect(scroller()!.scrollTop).toBeLessThan(most!);
    });
  }
  const table = scrollers[0]!()!;
  expect(await scroll(1, "bottom")).toEqual({ kind: "scroll", direction: "bottom", pane: 1 });
  await vi.waitFor(() => {
    const rows = table.querySelectorAll<HTMLElement>("[data-preview-row]");
    const last = rows[rows.length - 1]!;
    expect(last.dataset.previewRow).toBe("399");
    expect(last.getBoundingClientRect().bottom).toBeLessThan(
      table.getBoundingClientRect().bottom + 1,
    );
  }, 5_000);
  expect(await scroll(1, "top")).toEqual({ kind: "scroll", direction: "top", pane: 1 });
  await vi.waitFor(() => expect(table.scrollTop).toBe(0), 5_000);
  const pageHeight = scrollerOf(4, "iframe").clientHeight;
  expect(await scroll(4, "up")).toEqual({ kind: "error", reason: "at-end" });
  expect(await scroll(4, "down")).toEqual({ kind: "scroll", direction: "down", pane: 4 });
  await vi.waitFor(() =>
    expect(Math.abs(pageAt.mock.lastCall?.[0] - (pageHeight - 72))).toBeLessThan(2),
  );
  expect(chat?.scrollTop).toBe(chatAt);
});

it("shares Stage drags, double-click equalization and projector font measurements", async () => {
  using _style = installAppStyles();
  const thread = threadWithHistory("thread-stage-ratios", 1);
  using _environment = installFakeEnvironment([thread]);
  using server = serveStage({
    threadId: thread.id,
    activePane: 1,
    panes: ([1, 2, 3, 4] as const).map(stagePane),
  });
  await using _viewport = restoredViewport();
  await page.viewport(1800, 1000);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect
    .element(app.getByRole("button", { name: "Stage page 1", exact: true }))
    .toBeVisible();
  server.agent({
    layout: "stage",
    rows: 2,
    scale: 2,
    columnRatios: [0.6, 0.4],
    rowRatios: [0.7, 0.3],
  });
  const grid = document.querySelector<HTMLElement>("[data-stage-pane-split]")!;
  const divider = (orientation: string) =>
    grid.querySelector<HTMLElement>(`[role="separator"][aria-orientation="${orientation}"]`)!;
  await vi.waitFor(() => expect(divider("horizontal")?.getAttribute("aria-valuenow")).toBe("70"));
  expect(getComputedStyle(grid).getPropertyValue("--diffs-font-size")).toBe("26px");
  await vi.waitFor(() =>
    expect(server.viewports.at(-1)).toMatchObject({
      codeFontPx: 26,
      columnRatios: [0.6, 0.4],
      rowRatios: [0.7, 0.3],
    }),
  );
  const first = grid.querySelector<HTMLElement>("section")!;
  expect(first.clientWidth / grid.clientWidth).toBeCloseTo(0.6, 2);
  const handle = divider("vertical");
  using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
  const key = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  let writes = 0;
  using _watch = {
    [Symbol.dispose]: useRightPanelStore.subscribe((next, prev) => {
      if (next.byThreadKey[key]?.stage?.columnRatios !== prev.byThreadKey[key]?.stage?.columnRatios)
        writes++;
    }),
  };
  const drag = () => {
    handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 500 }));
    for (let i = 1; i <= 60; i++)
      handle.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 500 + (i * grid.clientWidth) / 600,
        }),
      );
  };
  const release = () => {
    handle.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    handle.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true }));
  };
  await act(drag);
  expect(first.clientWidth / grid.clientWidth).toBeCloseTo(0.7, 2);
  expect(writes).toBe(0);
  await act(release);
  expect(writes).toBe(1);
  await vi.waitFor(() => expect(server.current().columnRatios?.[0]).toBeCloseTo(0.7, 2));
  for (const axis of ["horizontal", "vertical"]) {
    await act(() => divider(axis).dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    await vi.waitFor(() =>
      expect(server.current()).toMatchObject({ columnRatios: [0.5, 0.5], rowRatios: [0.5, 0.5] }),
    );
    await act(() =>
      divider("horizontal").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      ),
    );
    await vi.waitFor(() => expect(server.current().rowRatios?.[0]).toBeCloseTo(0.54));
  }
  await act(() =>
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  await vi.waitFor(() => expect(server.current().rowRatios).toEqual([0.5, 0.5]));
  await act(drag);
  server.agent({ rows: 1, columnRatios: [0.2, 0.2, 0.2, 0.4] });
  await vi.waitFor(() => expect(handle.getAttribute("aria-valuenow")).toBe("20"));
  await act(release);
  expect(handle.getAttribute("aria-valuenow")).toBe("20");
  await page.viewport(1100, 900);
  await vi.waitFor(() => expect(handle.getAttribute("aria-valuenow")).toBe("50"));
  await act(drag);
  await act(release);
  expect(handle.getAttribute("aria-valuenow")).toBe("60");
  await page.viewport(1800, 1000);
  await vi.waitFor(() => expect(handle.getAttribute("aria-valuenow")).toBe("20"));
  expect(server.current().columnRatios).toEqual([0.2, 0.2, 0.2, 0.4]);
});

it.each(["reveal then scale", "scale then reveal"])("Stage keeps line 700 (%s)", async (order) => {
  using _style = installAppStyles();
  const thread = threadWithHistory("stage-file-typography", 1);
  using _environment = installFakeEnvironment([thread]);
  const contents = Array.from({ length: 900 }, (_, i) => `row ${i + 1}`).join("\n");
  using _file = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "wall.txt",
      contents,
      byteLength: contents.length,
      truncated: false,
    }),
  );
  const file = (line: number): StageSnapshot["panes"][number] => ({
    paneIndex: 1,
    activeItemId: "file:wall.txt",
    items: [
      {
        kind: "file",
        path: "wall.txt",
        id: "file:wall.txt",
        reveal: { line, alignment: "top", requestId: line },
      },
    ],
  });
  using server = serveStage({ threadId: thread.id, activePane: 1, panes: [file(10)] });
  await using _viewport = restoredViewport();
  await page.viewport(1600, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const row = (line: number) =>
    document
      .querySelector(".file-preview-virtualizer diffs-container")
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${line}"]`);
  const expectLine = (line: number, fontSize: string) =>
    vi.waitFor(
      () => {
        expect(server.viewports.at(-1)?.panes[0]?.visibleLines?.startLine).toBe(line);
        const scroller = document.querySelector(".file-preview-virtualizer")!;
        const target = row(line)!;
        expect(
          Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
        ).toBeLessThan(2);
        expect(getComputedStyle(target).fontSize).toBe(fontSize);
      },
      { timeout: 5000 },
    );
  await expectLine(10, "13px");
  const normal = server.viewports.at(-1)!.panes[0]!;
  expect(normal.codeWidthPx).toBeLessThan(normal.widthPx);
  if (order === "reveal then scale") {
    server.agent({ panes: [file(700)] });
    await expectLine(700, "13px");
    server.agent({ scale: 2 });
  } else {
    server.agent({ scale: 2 });
    server.agent({ panes: [file(700)] });
  }
  await vi.waitFor(() => expect(server.viewports.at(-1)?.codeFontPx).toBe(26));
  await expectLine(700, "26px");
  const scaled = server.viewports.at(-1)!.panes[0]!;
  expect(scaled.codeWidthPx).toBeLessThan(normal.codeWidthPx!);
  await _app.getByRole("button", { name: "Show file explorer" }).click();
  await vi.waitFor(() => expect(server.viewports.at(-1)?.panes[0]?.fileTreeVisible).toBe(true));
  expect(server.viewports.at(-1)?.panes[0]?.codeWidthPx).toBeLessThan(scaled.codeWidthPx! - 100);
  await _app.getByRole("button", { name: "Zoom out" }).click();
  // The button is the pane's, and leaves the Stage at what the agent chose.
  await vi.waitFor(() =>
    expect(server.current()).toMatchObject({ scale: 2, panes: [{ scale: 1.8 }] }),
  );
});

it("sizes the chat beside a Stage by its share, and hides and shows it with one button", async () => {
  const thread = threadWithHistory("thread-stage-split", 1);
  using _environment = installFakeEnvironment([thread]);
  using server = serveStage({
    threadId: thread.id,
    activePane: 1,
    panes: ([1, 2] as const).map(stagePane),
  });
  await using _viewport = restoredViewport();
  await page.viewport(1500, 900);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const panel = () => document.querySelector<HTMLElement>("[data-preview-panel-mode='inline']")!;
  const chatShare = () => {
    const width = Number.parseFloat(panel().style.getPropertyValue("--resizable-width"));
    return 100 * (1 - width / panel().parentElement!.clientWidth);
  };
  await expect
    .element(screen.getByRole("button", { name: "Stage page 2", exact: true }))
    .toBeVisible();
  // Nobody has chosen a width, and two panes need more than one does.
  await vi.waitFor(() => expect(chatShare()).toBeCloseTo(35, 0));

  server.agent({ chatWidthPct: 50 });
  await vi.waitFor(() => expect(chatShare()).toBeCloseTo(50, 0));

  // The user's drag replaces it, for the agent too.
  const handle = panel().querySelector(":scope > [role='separator']")!;
  using _capture = vi.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
  const pointer = { bubbles: true, pointerId: 1, button: 0 };
  const row = panel().parentElement!.clientWidth;
  await act(() => {
    handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 700 }));
    handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 700 + row / 10 }));
    handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 700 + row / 10 }));
  });
  await vi.waitFor(() => expect(server.current().chatWidthPct).toBeCloseTo(60, 0));
  expect(chatShare()).toBeCloseTo(60, 0);

  await screen.getByRole("button", { name: "Hide chat" }).click();
  await vi.waitFor(() => expect(server.current().layout).toBe("stage"));

  // Without the panel there is only the chat to show, until the panel is back.
  const toggle = screen.getByRole("button", { name: "Toggle right panel" });
  await toggle.click();
  await vi.waitFor(() => expect(server.current().layout).toBe("chat"));
  await toggle.click();
  await vi.waitFor(() => expect(server.current().layout).toBe("stage"));

  await screen.getByRole("button", { name: "Show chat" }).click();
  await vi.waitFor(() =>
    expect(server.current()).toMatchObject({ layout: "split", panes: { length: 2 } }),
  );
  await expect.element(screen.getByRole("button", { name: "Hide chat" })).toBeVisible();
  expect(chatShare()).toBeCloseTo(60, 0);
  await toggle.click();
  await vi.waitFor(() => expect(server.current().layout).toBe("chat"));
  await toggle.click();
  await vi.waitFor(() => expect(server.current().layout).toBe("split"));

  await vi.waitFor(() =>
    expect(server.viewports.at(-1)?.panes).toEqual([
      expect.objectContaining({ paneIndex: 1, itemId: "html:page-1", loaded: false }),
      expect.objectContaining({ paneIndex: 2, itemId: "html:page-2", loaded: false }),
    ]),
  );
});

it("applies a first-snapshot sidebar resize once and filters both threads and search results", async () => {
  using _style = installAppStyles();
  const thread = {
    ...threadWithHistory("stage-group-one", 1),
    group: { id: "team", name: "Team" },
  };
  const other = threadWithHistory("stage-group-two", 1);
  using _environment = installFakeEnvironment([thread, other], {
    settings: { threadGroupsEnabled: true },
  });
  using server = serveStage({ threadId: thread.id, activePane: 1, panes: [] });
  using _storage = { [Symbol.dispose]: () => localStorage.removeItem("chat_thread_sidebar_width") };
  localStorage.setItem("chat_thread_sidebar_width", "256");
  await using _viewport = restoredViewport();
  await page.viewport(1500, 900);
  server.askSidebar({
    widthScale: 0.5,
    visible: true,
    filterQuery: "stage-group",
    groupId: "team",
  });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const query = app.getByRole("combobox", { name: "Search threads" });
  await expect.element(query).toHaveValue("stage-group");
  const results = app.getByRole("listbox", { name: "Thread search results" });
  await expect.element(results.getByRole("option")).toHaveLength(1);
  await vi.waitFor(() =>
    expect(server.sidebarReport()).toMatchObject({
      widthPx: 208,
      widthRatio: 208 / 1500,
      clamped: true,
      filterQuery: "stage-group",
      groupId: "team",
      threadGroupsEnabled: true,
    }),
  );
  expect(localStorage.getItem("chat_thread_sidebar_width")).toBe("208");
  server.askSidebar({ filterQuery: null, widthRatio: 0.2 });
  await expect.element(query).toHaveValue("");
  await vi.waitFor(() =>
    expect(server.sidebarReport()).toMatchObject({
      widthPx: 300,
      widthRatio: 0.2,
      clamped: false,
      filterQuery: null,
      groupId: "team",
    }),
  );
  const rail = document.querySelector<HTMLElement>('[data-slot="sidebar-rail"]')!;
  using _capture = vi.spyOn(rail, "setPointerCapture").mockImplementation(() => {});
  await act(() => {
    const pointer = { pointerId: 1, bubbles: true };
    rail.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 300 }));
    rail.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 290.66667 }));
  });
  await vi.waitFor(() =>
    expect(server.sidebarReport()).toMatchObject({ widthPx: 291, widthRatio: 291 / 1500 }),
  );
  expect(localStorage.getItem("chat_thread_sidebar_width")).toBe("291");
  const otherRow = () =>
    document.querySelector(
      `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, other.id))}"]`,
    );
  expect(otherRow()).toBeNull();
  await app.router.navigate({ to: "/" });
  await expect.element(app.getByRole("button", { name: /Clear filter/ })).toBeVisible();
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await expect.element(app.getByText("Answer 0 for stage-group-one.")).toBeVisible();
  expect(otherRow()).toBeNull();
  server.askSidebar({ groupId: null });
  await vi.waitFor(() => expect(otherRow()).not.toBeNull());
  await vi.waitFor(() => expect(server.sidebarReport()?.groupId).toBeNull());
});

it("lets a Stage hide the sidebar, and never undoes what the user did with it since", async () => {
  const thread = threadWithHistory("thread-stage-sidebar", 1);
  const other = threadWithHistory("thread-stage-sidebar-other", 1);
  using _environment = installFakeEnvironment([thread, other]);
  using server = serveStage({ threadId: thread.id, activePane: 1, panes: [stagePane(1)] });
  server.askSidebar(false, 6000);
  using _sidebar = {
    [Symbol.dispose]: () => localStorage.removeItem("chat_thread_sidebar_open"),
  };
  await using _viewport = restoredViewport();
  await page.viewport(1500, 900);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect
    .element(app.getByRole("button", { name: "Stage page 1", exact: true }))
    .toBeVisible();
  const sidebar = () =>
    document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!.dataset.sidebarState;
  const toggleSidebar = () =>
    act(() => document.querySelector<HTMLElement>("[data-sidebar-control] button")!.click());
  expect(sidebar()).toBe("expanded");

  server.askSidebar({ visible: false, groupId: "disabled" });
  await vi.waitFor(() => expect(sidebar()).toBe("collapsed"));
  await vi.waitFor(() => expect(server.sidebar()).toBe(false));
  expect(server.sidebarReport()).toMatchObject({ threadGroupsEnabled: false, groupId: null });

  await toggleSidebar();
  await vi.waitFor(() => expect(server.sidebar()).toBe(true));
  server.agent({ panes: ([1, 2] as const).map(stagePane) });
  await expect
    .element(app.getByRole("button", { name: "Stage page 2", exact: true }))
    .toBeVisible();
  expect(sidebar()).toBe("expanded");

  // With nothing on the Stage, the agent still reads what the window shows.
  server.agent({ layout: "chat", panes: [] });
  await toggleSidebar();
  await vi.waitFor(() => expect(server.sidebar()).toBe(false));
  await toggleSidebar();
  await vi.waitFor(() => expect(server.sidebar()).toBe(true));

  // Reopened from another thread, it stays open here, and the agent can still hide it again.
  server.askSidebar(false);
  await vi.waitFor(() => expect(server.sidebar()).toBe(false));
  using _otherStage = answerRpc(WS_METHODS.subscribeStage, () => Stream.never);
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await expect.element(app.getByText("Answer 0 for thread-stage-sidebar-other.")).toBeVisible();
  await toggleSidebar();
  await vi.waitFor(() => expect(sidebar()).toBe("expanded"));
  _otherStage[Symbol.dispose]();
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${thread.id}` });
  await vi.waitFor(() => expect(server.sidebar()).toBe(true));
  expect(sidebar()).toBe("expanded");
  server.askSidebar(false);
  await vi.waitFor(() => expect(sidebar()).toBe("collapsed"));
});

it("keeps a plain Stage diff unscoped when switching back to its tab", async () => {
  const thread = threadWithHistory("thread-stage-diff-tab", 1);
  using _environment = installFakeEnvironment([thread]);
  const stage: StageSnapshot = {
    threadId: thread.id,
    revision: 1,
    updatedAt: "2026-01-01T00:00:00.000Z",
    layout: "split",
    activePane: 1,
    panes: [
      {
        paneIndex: 1,
        activeItemId: "html:diagram",
        items: [
          { id: "diff", kind: "diff" },
          { id: "html:diagram", kind: "html", artifactId: "diagram", title: "Diagram" },
        ],
      },
    ],
    selection: null,
  };
  using _stage = answerRpc(WS_METHODS.subscribeStage, () => Stream.succeed(stage));
  const sync = vi.fn((input: StageSyncInput) =>
    Effect.succeed({
      ...stage,
      revision: 2,
      panes: input.panes ?? stage.panes,
    }),
  );
  using _sync = answerRpc(WS_METHODS.stageSync, sync);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Diagram", exact: true })).toBeVisible();
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  act(() => useDiffPanelStore.getState().selectTurn(ref, RunId.make("local-turn")));
  await page.getByRole("button", { name: "Diff", exact: true }).click();

  await vi.waitFor(() => {
    const pane = sync.mock.lastCall?.[0].panes?.[0];
    expect(pane?.activeItemId).toBe("diff");
    expect(pane?.items.find(({ id }) => id === "diff")).toEqual({ id: "diff", kind: "diff" });
  });
});

it("shows a call's state and all of its controls in one pill above the composer", async () => {
  const thread = threadWithHistory("thread-voice-pill", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using end = vi.spyOn(liveVoiceCalls, "stop").mockResolvedValue(undefined);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(screen.getByRole("button", { name: "Start call" })).toBeVisible();

  await call.show({});
  const pill = screen.getByRole("group", { name: "Voice call" });
  await expect.element(pill).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start call" })).not.toBeInTheDocument();
  expect(pill.element().closest('[data-chat-composer-stack="true"]')).not.toBeNull();
  expect(pill.element().closest('[data-chat-composer-main-surface="true"]')).toBeNull();
  expect(pill.element().querySelector("canvas")).not.toBeNull();
  for (const button of screen.getByRole("button", { name: /call|Mute/ }).elements())
    expect(pill.element().contains(button)).toBe(true);
  // Only another call holds this one.
  await expect.element(screen.getByRole("button", { name: /hold/i })).not.toBeInTheDocument();

  for (const [view, status] of [
    [{}, "Listening"],
    [{ microphoneMuted: true }, "MutedNot listening"],
    [{ state: "starting" }, "Connecting"],
    [{ reconnecting: true }, "Connecting"],
  ] as const) {
    await call.show(view);
    await vi.waitFor(() => expect(pill.element().textContent).toBe(status));
    await expect.element(screen.getByRole("button", { name: "End call" })).toBeEnabled();
  }
  await call.show({ state: "held", reconnecting: true });
  const resume = pill.getByRole("button", { name: "Resume call" });
  await expect.element(resume).toHaveTextContent("On hold · Connecting");
  await call.show({ state: "held", microphoneMuted: true });
  await vi.waitFor(() => expect(pill.element().textContent).toBe("MutedOn hold"));
  await expect
    .element(screen.getByRole("status").filter({ hasText: /^On hold$/ }))
    .toBeInTheDocument();
  await userEvent.click(resume);
  expect(call.setHeld).toHaveBeenLastCalledWith(call.target, false);

  await userEvent.click(screen.getByRole("button", { name: "End call" }));
  expect(end).toHaveBeenCalledExactlyOnceWith(call.target);
});

it("hides the composer for a call, but never a question, typed text or the way back", async () => {
  const thread = threadWithHistory("thread-voice-composer", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _focus = { [Symbol.dispose]: startWorkspaceFocusIn(document) };
  using _styles = applyAppStyles();
  await using _viewport = restoredViewport();
  await page.viewport(1200, 800);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  const editor = screen.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Half a thought");
  await screen.getByRole("button", { name: "Hide composer" }).click();
  await expect.element(editor).not.toBeVisible();
  const pill = screen.getByRole("group", { name: "Voice call" });
  await vi.waitFor(() => expect(document.activeElement).toBe(pill.element()));

  const request = (status: "pending" | "resolved") =>
    act(() =>
      pushThreadEvent({
        id: EventId.make(`request-${status}`),
        type: "runtime-request.updated",
        threadId: thread.id,
        occurredAt: thread.runs[0]!.requestedAt,
        payload: {
          id: RuntimeRequestId.make("request"),
          nodeId: NodeId.make("node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status,
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session"),
          },
          createdAt: thread.runs[0]!.requestedAt,
          resolvedAt: status === "pending" ? null : thread.runs[0]!.requestedAt,
        },
      }),
    );
  await request("pending");
  await expect.element(editor).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Hide composer" })).toBeDisabled();
  await request("resolved");
  await expect.element(editor).not.toBeVisible();

  await userEvent.keyboard("s");
  await expect.element(editor).toBeVisible();
  await expect.element(editor).toHaveTextContent("Half a thoughts");
  await expect.element(editor).toHaveFocus();

  // Mounting it again, as another window does, is no edit.
  await screen.getByRole("button", { name: "Hide composer" }).click();
  await act(() => screen.router.history.push("/issues"));
  await expect.element(editor).not.toBeInTheDocument();
  await act(() => screen.router.history.back());
  await expect.element(pill).toBeVisible();
  await expect.element(editor).not.toBeVisible();

  await call.show({ id: "the next one" });
  await expect.element(editor).toBeVisible();
});

it("lets the agent of a call hide the composer and size the captions, as its user can", async () => {
  const thread = threadWithHistory("thread-voice-agent", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using server = serveStage({
    threadId: thread.id,
    activePane: 1,
    panes: [{ paneIndex: 1, activeItemId: "diff", items: [{ id: "diff", kind: "diff" }] }],
  });
  using _styles = applyAppStyles();
  using _kept = {
    [Symbol.dispose]: () => localStorage.removeItem("t3code:live-voice-captions-size:v1"),
  };
  await using _viewport = restoredViewport();
  await page.viewport(1400, 900);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = screen.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await vi.waitFor(() => expect(server.controls()).toHaveProperty("detailsVisible"));
  expect(server.controls()?.composerVisible).toBeUndefined();
  expect(server.controls()?.captions).toBeUndefined();

  await call.show({});
  const reports = (controls: object) =>
    vi.waitFor(() => expect(server.controls()).toMatchObject(controls));
  await reports({ composerVisible: true, captions: "normal" });
  act(() => server.askWindow("composerVisible", false));
  await expect.element(editor).not.toBeVisible();
  await reports({ composerVisible: false });
  await screen.getByRole("button", { name: "Show composer" }).click();
  await reports({ composerVisible: true });

  act(() => server.askWindow("captions", "large"));
  await reports({ captions: "large" });
  const pill = screen.getByRole("group", { name: "Voice call" });
  await pill.getByRole("button", { name: "Hide chat" }).click();
  await vi.waitFor(() => expect(server.controls()?.composerVisible).toBeUndefined());
  await pill.getByRole("button", { name: "Captions" }).click();
  await userEvent.click(page.getByRole("menuitemradio", { name: "Off" }));
  await reports({ captions: "off" });
});

it("has the composer in view while a queued message is edited in it", async () => {
  const history = threadWithHistory("thread-voice-queue", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _styles = applyAppStyles();
  await using _viewport = restoredViewport();
  await page.viewport(1200, 800);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  await userEvent.click(page.getByLabelText("Edit queued message"));
  await expect.element(screen.getByTestId("composer-editor")).toHaveTextContent("Queued message");
  act(() => setCallComposerHidden(call.target, true));
  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Hide composer" })).toBeDisabled();
  await userEvent.click(page.getByRole("button", { name: "Cancel editing queued message" }));
  await expect.element(screen.getByTestId("composer-editor")).not.toBeVisible();
});

it("keeps End call on the screen over suggestions and a tall draft in a low window", async () => {
  const thread = threadWithHistory("thread-voice-low", 1);
  // Too long for a row in any font, as only what a row cuts off gets a tooltip.
  const description = "What this skill is for. ".repeat(10).trim();
  const skills = Array.from({ length: 10 }, (_, index) => ({
    name: `skill-${index}`,
    description,
    path: `/skills/${index}/SKILL.md`,
    enabled: true,
  }));
  using _environment = installFakeEnvironment([thread], {
    providers: [{ ...CODEX_PROVIDER, skills }],
  });
  using call = fakeLiveVoiceCall(thread.id);
  using stop = vi.spyOn(liveVoiceCalls, "stop").mockResolvedValue(undefined);
  using _styles = applyAppStyles();
  await using _viewport = restoredViewport();
  await page.viewport(400, 360);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  await userEvent.click(screen.getByRole("button", { name: "Expand composer" }));
  await userEvent.keyboard("$");
  const list = page.getByRole("listbox");
  // The list, and the pill on it, are outside of the app's own element.
  const end = page.getByRole("button", { name: "End call" });
  const isInReach = () => {
    const { bottom, height, left, top, width } = end.element().getBoundingClientRect();
    expect(top).toBeGreaterThanOrEqual(0);
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    expect(end.element().contains(hit)).toBe(true);
    return bottom;
  };
  await expect.element(list).toBeVisible();
  await expect.element(end).toBeVisible();
  expect(isInReach()).toBeLessThanOrEqual(list.element().getBoundingClientRect().top);
  // What a row cuts off shows above the pill, or not at all where there is no room.
  const tooltip = () => document.querySelector('[data-slot="tooltip-popup"]');
  // Throws until the tooltip is there, so that hidden is never only not drawn yet.
  const isShown = () => tooltip()!.checkVisibility({ visibilityProperty: true });
  await vi.waitFor(() => expect(isShown()).toBe(false));
  await page.viewport(400, 800);
  await vi.waitFor(() => {
    expect(isShown()).toBe(true);
    expect(tooltip()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      page.getByRole("group", { name: "Voice call" }).element().getBoundingClientRect().top,
    );
  });
  await page.viewport(400, 360);
  await vi.waitFor(() => expect(isShown()).toBe(false));
  const composerTop = () =>
    document.querySelector('[data-chat-composer-main-surface="true"]')!.getBoundingClientRect().top;
  const top = composerTop();
  await userEvent.click(end);
  expect(stop).toHaveBeenCalledExactlyOnceWith(call.target);
  await userEvent.click(screen.getByTestId("composer-editor"));
  await userEvent.keyboard("{Backspace}");
  await expect.element(list).not.toBeInTheDocument();
  await expect.element(end).toBeVisible();
  expect(composerTop()).toBe(top);

  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  act(() => useComposerDraftStore.getState().setPrompt(ref, "A long line of it\n".repeat(30)));
  addPreparingComposerImages(
    scopedThreadKey(ref),
    Array.from({ length: 6 }, (_, index) => ({
      id: `image-${index}`,
      name: "shot.png",
      file: new File([PNG], "shot.png"),
      hidden: false,
    })),
  );
  await vi.waitFor(() => {
    const surface = document.querySelector('[data-chat-composer-main-surface="true"]')!;
    expect(surface.getBoundingClientRect().height).toBeGreaterThan(window.innerHeight * 0.8);
  });
  await vi.waitFor(isInReach);
});

/** Where the browser's own mouse is, in the test's page, which a frame can hold at another size. */
async function mouse(
  type: "mouseMoved" | "mousePressed" | "mouseReleased",
  at: Record<"x" | "y", number>,
) {
  const frame = window.frameElement!.getBoundingClientRect();
  const scale = frame.width / window.innerWidth;
  await cdp().send("Input.dispatchMouseEvent", {
    type,
    x: frame.left + at.x * scale,
    y: frame.top + at.y * scale,
    ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }),
  });
}

it("puts away only the controls of the thread it is asked for in", async () => {
  const threads = ["called", "other"].map((name) => threadWithHistory(`thread-voice-${name}`, 1));
  using _environment = installFakeEnvironment(threads);
  using call = fakeLiveVoiceCall(threads[0]!.id);
  using _styles = applyAppStyles();
  await using _viewport = restoredViewport();
  await page.viewport(1200, 800);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${threads[0]!.id}`);
  await call.show({});
  const mark = screen.getByRole("button", { name: "Show call controls" });
  const toggle = () => userEvent.keyboard("{Control>}{Alt>}v{/Alt}{/Control}");
  await expect.element(screen.getByRole("group", { name: "Voice call" })).toBeVisible();
  await toggle();
  await expect.element(mark).toBeVisible();
  const params = (index: number) => ({
    environmentId: ENVIRONMENT_ID,
    threadId: threads[index]!.id,
  });
  const show = (index: number) =>
    act(() => screen.router.navigate({ to: "/$environmentId/$threadId", params: params(index) }));
  await show(1);
  await expect.element(screen.getByText(`Answer 0 for ${threads[1]!.id}.`)).toBeVisible();
  await toggle();
  await show(0);
  await expect.element(mark).toBeVisible();
  await call.show({ id: "the next one" });
  await expect.element(mark).not.toBeInTheDocument();
});

it("leaves a mark of a pill that is put away, and brings it back when it is needed", async () => {
  const thread = threadWithHistory("thread-voice-away", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _styles = applyAppStyles();
  await using _viewport = restoredViewport();
  await page.viewport(1200, 800);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  const pill = screen.getByLabelText("Voice call", { exact: true });
  const hide = pill.getByRole("button", { name: "Hide call controls" });
  const mark = screen.getByRole("button", { name: "Show call controls" }).first();
  // The mouse is on the pill, which goes all the same.
  await userEvent.click(hide);
  await expect.element(pill).not.toBeVisible();
  await expect.element(mark).toHaveAccessibleDescription("Microphone on");
  await call.show({ microphoneMuted: true });
  await expect.element(mark).toHaveAccessibleDescription("Microphone muted");
  await call.show({ state: "held" });
  await expect.element(mark).toHaveAccessibleDescription("On hold");

  await call.show({});
  await userEvent.hover(mark);
  await expect.element(pill).toBeVisible();
  await userEvent.unhover(mark);
  await expect.element(pill).not.toBeVisible();

  await call.show({ reconnecting: true });
  await expect.element(pill).toBeVisible();
  await expect.element(hide).toBeDisabled();
  await call.show({});
  await expect.element(pill).not.toBeVisible();

  // The pill opens around the mark, whose place stays what it is, also where On hold resumes a call.
  await call.show({ state: "held" });
  const clicked: EventTarget[] = [];
  const listening = new AbortController();
  using _listening = { [Symbol.dispose]: () => listening.abort() };
  document.addEventListener("click", ({ target }) => clicked.push(target!), {
    capture: true,
    signal: listening.signal,
  });
  const place = mark.element().getBoundingClientRect();
  const middle = { x: place.left + place.width / 2, y: place.top + place.height / 2 };
  await mouse("mouseMoved", { x: middle.x, y: 100 });
  await expect.element(pill).not.toBeVisible();
  await mouse("mouseMoved", { x: middle.x + 40, y: middle.y });
  await mouse("mousePressed", { x: middle.x + 40, y: middle.y });
  await mouse("mouseReleased", { x: middle.x + 40, y: middle.y });
  expect(clicked).toHaveLength(1);
  expect(document.querySelector("[data-live-voice-away]")!.contains(clicked[0] as Node)).toBe(
    false,
  );
  await expect.element(pill).toBeVisible();
  await mouse("mouseMoved", middle);
  await mouse("mousePressed", middle);
  await mouse("mouseReleased", middle);
  await expect.element(hide).toBeEnabled();
  expect(call.setHeld).not.toHaveBeenCalled();
  await mouse("mouseMoved", { x: middle.x, y: 100 });
  await expect.element(mark).not.toBeInTheDocument();
});

/** Lays the app out as users see it. The other tests here need no styles. */
function applyAppStyles() {
  const style = document.createElement("style");
  style.textContent = appStyles;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("keeps Stop apart from End call on a phone", async () => {
  const history = threadWithHistory("thread-voice-stop", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [run] };
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _styles = applyAppStyles();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(412, 915);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  const composer = () =>
    document.querySelector<HTMLElement>("[data-chat-composer-mobile-collapsed]")!;
  const canvas = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })!;
  const redness = (element: HTMLElement) => {
    canvas.fillStyle = "white";
    canvas.fillRect(0, 0, 1, 1);
    canvas.fillStyle = getComputedStyle(element).backgroundColor;
    canvas.fillRect(0, 0, 1, 1);
    const [red, green] = canvas.getImageData(0, 0, 1, 1).data;
    return red! - green!;
  };
  for (const collapsed of ["true", "false"]) {
    if (collapsed === "false")
      await userEvent.click(screen.getByRole("button", { name: "Expand composer" }));
    await vi.waitFor(() => {
      expect(composer().dataset.chatComposerMobileCollapsed).toBe(collapsed);
      const button = (name: string) =>
        screen.getByRole("button", { name }).element() as HTMLElement;
      const [end, stop] = [button("End call"), button("Stop generation")];
      const [from, to] = [end, stop].map((element) => element.getBoundingClientRect());
      // A thumb covers about 44 px around where it aims.
      expect(
        Math.hypot(
          from!.left + from!.width / 2 - to!.left - to!.width / 2,
          from!.top + from!.height / 2 - to!.top - to!.height / 2,
        ),
      ).toBeGreaterThanOrEqual(44);
      expect(redness(end)).toBeGreaterThan(100);
      expect(redness(stop)).toBeLessThan(20);
    });
  }
});

/** A thread's Stage beside the chat, with a diagram that is taller than any window. */
function diagramStage(threadId: ThreadId) {
  const source = `flowchart TD\n${"ABCDEFGHIJKLMNOPQRST".split("").join(" --> ")}`;
  const stage: StageSnapshot = {
    threadId,
    revision: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
    layout: "split",
    activePane: 1,
    panes: [
      {
        paneIndex: 1,
        activeItemId: "diagram:Flow",
        items: [{ id: "diagram:Flow", kind: "diagram", title: "Flow", source }],
      },
    ],
    selection: null,
  };
  const maximized = Promise.withResolvers<StageSnapshot>();
  const stack = new DisposableStack();
  stack.use(
    answerRpc(WS_METHODS.subscribeStage, () =>
      Stream.concat(
        Stream.succeed(stage),
        Stream.fromEffect(Effect.promise(() => maximized.promise)),
      ),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.stageSync, (input: StageSyncInput) =>
      Effect.succeed({
        ...stage,
        layout: input.layout ?? stage.layout,
        revision: (input.baseRevision ?? 0) + 1,
      }),
    ),
  );
  return {
    /** An agent or a call has it fill the window. */
    maximize: () => maximized.resolve({ ...stage, layout: "stage", revision: 4 }),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it("gives a finger room on a call, and no keyboard on the way back to the chat", async () => {
  const touch = async (enabled: boolean) => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const thread = threadWithHistory("thread-voice-touch", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _styles = applyAppStyles();
  using _focus = { [Symbol.dispose]: startWorkspaceFocusIn(document) };
  using _stage = diagramStage(thread.id);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(412, 915);
  await using _screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  const visible = (name: string) =>
    [...document.querySelectorAll<HTMLElement>(`button[aria-label="${name}"]`)].find((button) =>
      button.checkVisibility(),
    )!;
  /** How wide and high what reacts to a finger is, through the middle of the button. */
  const reach = (name: string) => {
    const button = visible(name);
    const { height, left, top, width } = button.getBoundingClientRect();
    const [x, y] = [left + width / 2, top + height / 2];
    const count = (at: (offset: number) => Element | null) =>
      Array.from({ length: 81 }, (_, index) => index - 40).filter((offset) =>
        button.contains(at(offset)),
      ).length;
    return [
      count((offset) => document.elementFromPoint(x + offset, y)),
      count((offset) => document.elementFromPoint(x, y + offset)),
    ];
  };
  const expectRoom = (...names: string[]) =>
    vi.waitFor(() => {
      for (const side of names.flatMap(reach)) expect(side).toBeGreaterThanOrEqual(43);
    });
  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  const showChat = page.getByRole("button", { name: "Show chat" });
  await expect.element(zoomIn).toBeVisible();
  await expectRoom("More call controls", "End call", "Zoom out", "Zoom in");
  await userEvent.click(showChat);
  await expectRoom("More call controls", "End call");

  // Neither does the message box unfold for the pill, which the step after this needs.
  await userEvent.click(page.getByRole("button", { name: "More call controls" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Hide call controls" }));
  const mark = page.getByRole("button", { name: "Show call controls" });
  await userEvent.click(mark);
  await expectRoom("More call controls", "End call");

  // From here the message box has the focus when the Stage opens.
  await userEvent.click(page.getByRole("button", { name: "Expand composer" }));
  await expectRoom("More call controls", "End call");
  await userEvent.click(page.getByRole("button", { name: "Toggle right panel" }));
  await expect.element(zoomIn).toBeVisible();
  await userEvent.click(showChat);
  await vi.waitFor(() =>
    expect(document.activeElement?.closest('[data-workspace-area="conversation"]')).not.toBeNull(),
  );
});

it("gives a Stage that fills the window to the diagram, not to its zoom buttons", async () => {
  const thread = threadWithHistory("thread-stage-focus", 1);
  using _environment = installFakeEnvironment([thread]);
  using _styles = applyAppStyles();
  using _focus = { [Symbol.dispose]: startWorkspaceFocusIn(document) };
  using stage = diagramStage(thread.id);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1400, 900);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Zoom in" })).toBeVisible();
  await userEvent.click(screen.getByTestId("composer-editor"));
  stage.maximize();
  const diagram = document.querySelector<HTMLElement>("[data-stage-diagram-view]")!;
  await vi.waitFor(() => expect(document.activeElement).toBe(diagram));
  expect(diagram.scrollTop).toBe(0);
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect(diagram.scrollTop).toBeGreaterThan(100));
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(page.getByRole("button", { name: "Expand diagram" })).toHaveFocus();
});

it("keeps live call controls in reach while the Stage fills the workspace", async () => {
  const thread = threadWithHistory("thread-voice-stage", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _styles = applyAppStyles();
  const stage: StageSnapshot = {
    threadId: thread.id,
    revision: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
    layout: "split",
    activePane: 1,
    panes: [
      {
        paneIndex: 1,
        activeItemId: "html:diagram",
        items: [{ id: "html:diagram", kind: "html", artifactId: "diagram", title: "Diagram" }],
      },
    ],
    selection: null,
    scale: 2.25,
  };
  using _stage = answerRpc(WS_METHODS.subscribeStage, () => Stream.succeed(stage));
  const sync = vi.fn((input: StageSyncInput) =>
    Effect.succeed({
      ...stage,
      layout: input.layout ?? stage.layout,
      revision: (input.baseRevision ?? 0) + 1,
    }),
  );
  using _sync = answerRpc(WS_METHODS.stageSync, sync);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1400, 900);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using start = vi.spyOn(liveVoiceCalls, "start").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Hide chat", exact: true }).click();
  const dock = await vi.waitFor(() => {
    const floating = document.querySelector<HTMLElement>("[data-live-voice-dock]");
    expect(floating).not.toBeNull();
    return page.elementLocator(floating!);
  });
  await dock.getByRole("button", { name: "Start call" }).click();
  expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(call.target));
  await call.show({});
  const pill = screen.getByRole("group", { name: "Voice call" });
  await expect.element(pill).toBeVisible();
  expect(pill.element().closest("[data-chat-column]")).toBeNull();
  await vi.waitFor(() => {
    const panel = document.querySelector(
      '[data-preview-panel-maximized="true"] [data-right-panel-surface-content]',
    )!;
    // The panes have all of the height, and the pill floats over their end.
    expect(panel.getBoundingClientRect().bottom).toBeCloseTo(window.innerHeight, 0);
    const { bottom, left, right } = pill.element().getBoundingClientRect();
    expect(bottom).toBeLessThan(window.innerHeight);
    const middle = panel.getBoundingClientRect();
    expect(left + right).toBeCloseTo(middle.left + middle.right, 0);
  });
  await expect.element(screen.getByRole("button", { name: "End call" })).toBeEnabled();
  await vi.waitFor(() =>
    expect(sync).toHaveBeenCalledWith(
      expect.objectContaining({ baseRevision: 3, layout: "stage" }),
      ENVIRONMENT_ID,
    ),
  );
  // The user's words stay above a reply only where both fit whole.
  const say = async (user: string, reply: string) => {
    words.mockReturnValue({ saying: user, said: "", reply: "", read: "", isTalkedOver: false });
    activity.mockReturnValue("listening");
    await call.show({});
    words.mockReturnValue({ saying: "", said: user, reply, read: "", isTalkedOver: false });
    activity.mockReturnValue("speaking");
    await call.show({});
    const captions = screen.getByRole("group", { name: "What is being said" }).element();
    const lines = captions.firstElementChild!;
    const inLines = (height: number) =>
      Math.round(height / Number.parseFloat(getComputedStyle(lines).lineHeight));
    const [question, answer] = [...lines.children].map((line) =>
      inLines(line.getBoundingClientRect().height),
    );
    return { question, answer, box: inLines(lines.clientHeight) };
  };
  using words = vi.spyOn(liveVoiceCalls, "getLatestWords");
  using activity = vi.spyOn(liveVoiceCalls, "getActivity");
  expect(await say("How?", "By its key.")).toEqual({ question: 1, answer: 1, box: 2 });
  const long = "Which of these steps would charge the same card twice? ".repeat(3);
  // What has no room leaves no empty lines behind.
  expect(await say(long, "None.")).toEqual({ question: 0, answer: 1, box: 1 });
  expect(await say("How?", long)).toMatchObject({ question: 0, box: 2 });
  words.mockReturnValue({
    saying: "And then?",
    said: "",
    reply: "",
    read: "",
    isTalkedOver: false,
  });
  activity.mockReturnValue("listening");
  await call.show({});
  await expect.element(screen.getByText("And then?")).toBeVisible();

  // Words that are talked over go at once, but not from under a user who moves them with the keys.
  await say("How?", "By its key.");
  const captions = screen.getByRole("group", { name: "What is being said" });
  (captions.element() as HTMLElement).focus();
  await captions.click();
  words.mockReturnValue({ saying: "", said: "", reply: "", read: "", isTalkedOver: true });
  await call.show({});
  await expect.element(captions).toHaveFocus();
  await act(() => (captions.element() as HTMLElement).blur());
  await expect.element(captions).not.toBeInTheDocument();

  await pill.getByRole("button", { name: "Show chat" }).click();
  await vi.waitFor(() =>
    expect(sync).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseRevision: 4, layout: "split" }),
      ENVIRONMENT_ID,
    ),
  );
});

it("shows a diff's last lines above the controls of a call on a zoomed Stage", async () => {
  const [size, place] = ["size", "place"].map((name) => `t3code:live-voice-captions-${name}:v1`);
  localStorage.setItem(place!, JSON.stringify({ left: 0.2, bottom: 0.08 }));
  using _kept = {
    [Symbol.dispose]: () => {
      localStorage.removeItem(place!);
      localStorage.removeItem(size!);
    },
  };
  const thread = threadWithHistory("thread-voice-diff", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using _styles = applyAppStyles();
  const files = Array.from({ length: 40 }, (_, index) => `file-${index + 10}.ts`);
  const patch = files.map(
    (path) =>
      `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,2 @@\n+first\n+last of ${path}\n`,
  );
  const source: ReviewDiffPreviewSource = {
    id: "branch",
    kind: "branch-range",
    title: "Changes",
    baseRef: "main",
    headRef: "HEAD",
    diff: patch.join(""),
    diffHash: "diff",
    truncated: false,
  };
  using _diff = answerRpc(WS_METHODS.reviewGetDiffPreview, () =>
    Effect.succeed({ cwd: "/project", generatedAt: DateTime.makeUnsafe(0), sources: [source] }),
  );
  using server = serveStage({
    threadId: thread.id,
    activePane: 1,
    panes: [{ paneIndex: 1, activeItemId: "diff", items: [{ id: "diff", kind: "diff" }] }],
  });
  await using _viewport = restoredViewport();
  await page.viewport(1920, 1080);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  await expect.element(screen.getByRole("button", { name: "Show file tree" })).toBeVisible();
  server.agent({ layout: "stage", scale: 2.25 });
  await screen.getByRole("button", { name: "Show file tree" }).click();
  await screen.getByRole("treeitem", { name: files.at(-1)! }).click();
  const expectLastLineAbove = (selector: string) => {
    const above = document.querySelector(selector)!.getBoundingClientRect();
    const last = [...document.querySelectorAll(".diff-render-surface diffs-container")]
      .flatMap((file) => [...file.shadowRoot!.querySelectorAll('[data-line="2"]')])
      .find((line) => line.textContent?.includes(files.at(-1)!));
    const { bottom, height } = last!.getBoundingClientRect();
    expect(height).toBeGreaterThan(30);
    expect(bottom).toBeLessThanOrEqual(above.top);
  };
  await vi.waitFor(() => expectLastLineAbove('[aria-label="Voice call"]'));

  // Moved up a little, captions still lie over the end, and the agent hears what they leave to see.
  using _words = vi.spyOn(liveVoiceCalls, "getLatestWords").mockReturnValue({
    saying: "",
    said: "",
    reply: "Which of these steps would charge the same card twice? ".repeat(3),
    read: "",
    isTalkedOver: false,
  });
  using _activity = vi.spyOn(liveVoiceCalls, "getActivity").mockReturnValue("speaking");
  await call.show({});
  const surface = document.querySelector<HTMLElement>(".diff-render-surface")!;
  await vi.waitFor(() => {
    surface.scrollTop = surface.scrollHeight;
    expectLastLineAbove("[data-live-voice-captions-box]");
  });
  const rowsInView = () => server.viewports.at(-1)?.panes[0]?.visibleRows ?? 0;
  await vi.waitFor(() => expect(rowsInView()).toBeGreaterThan(0));
  const rows = rowsInView();
  await act(() => setLiveVoiceCaptionsSize("very-large"));
  await vi.waitFor(() => expect(rowsInView()).toBeLessThan(rows));

  // The button that starts a call takes less room than the pill, which grows with the Stage.
  await call.show(null);
  const left = () => surface.scrollHeight - surface.clientHeight - surface.scrollTop;
  await vi.waitFor(() => {
    surface.scrollTop = surface.scrollHeight;
    expect(left()).toBeLessThan(1);
  });
  await call.show({});
  await vi.waitFor(() => {
    // 48 px for the pill, at 225 percent, and what the captions take.
    expect(Number.parseFloat(getComputedStyle(surface).scrollPaddingBottom)).toBeGreaterThan(108);
    expect(left()).toBeLessThan(1);
  });
});

it("keeps the call controls and the way back to the chat in reach of a phone's Stage", async () => {
  const thread = threadWithHistory("thread-voice-phone", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using end = vi.spyOn(liveVoiceCalls, "stop").mockResolvedValue(undefined);
  using _styles = applyAppStyles();
  using server = serveStage({
    threadId: thread.id,
    activePane: 1,
    panes: [
      {
        paneIndex: 1,
        activeItemId: "diagram",
        items: [{ id: "diagram", kind: "diagram", source: "flowchart TD\n A[Read] --> B[Check]" }],
      },
    ],
  });
  await using _viewport = restoredViewport();
  await page.viewport(412, 915);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  await expect.element(page.getByText("Check", { exact: true })).toBeVisible();
  const sheet = page.getByRole("dialog", { name: "Workspace panel" });
  await vi.waitFor(() => expect(sheet.element().getBoundingClientRect().left).toBe(0));
  // Without it, the server takes a split Stage to have the chat beside it, or another client's word.
  await vi.waitFor(() => expect(server.shownIn()).toEqual(["open", true]));
  await page.getByRole("button", { name: "End call" }).click();
  expect(end).toHaveBeenCalledExactlyOnceWith(call.target);
  expect(server.current().layout).toBe("split");
  // With another tab in front, the sheet is that tab's and the Stage is out of view.
  await call.show(null);
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  act(() => useRightPanelStore.getState().open(ref, "files"));
  await vi.waitFor(() => expect(sheet.element().getBoundingClientRect().left).toBeGreaterThan(0));
  await expect.element(page.getByRole("button", { name: "Show chat" })).not.toBeInTheDocument();
  await expect.element(sheet.getByRole("button", { name: "Start call" })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(server.shownIn()).toEqual(["closed", false]));
  // A diff that is not on the Stage has no zoom, and keeps the buttons that would make way for it.
  act(() =>
    useRightPanelStore.setState(({ byThreadKey }) => {
      const key = scopedThreadKey(ref);
      const panel = byThreadKey[key]!;
      const diff = { id: "diff", kind: "diff" } as const;
      return {
        byThreadKey: {
          ...byThreadKey,
          [key]: { ...panel, surfaces: [...panel.surfaces, diff], activeSurfaceId: diff.id },
        },
      };
    }),
  );
  await expect.element(sheet.getByRole("button", { name: "Split diff view" })).toBeVisible();
  act(() => useRightPanelStore.getState().activateSurface(ref, "diagram"));
  await vi.waitFor(() => expect(sheet.element().getBoundingClientRect().left).toBe(0));
  await call.show({});
  await sheet
    .getByRole("group", { name: "Voice call" })
    .getByRole("button", { name: "Show chat" })
    .click();
  await expect.element(sheet).not.toBeInTheDocument();
  await vi.waitFor(() => expect(server.current().layout).toBe("chat"));
  await expect.element(page.getByRole("button", { name: "End call" })).toBeVisible();
});

it("says when the thread a call has moved to is on screen, once", async () => {
  const thread = threadWithHistory("thread-voice-shown", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  await call.show({});
  using shown = vi.spyOn(liveVoiceCalls, "reportThreadShown").mockReturnValue(undefined);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(screen.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(shown).toHaveBeenCalledExactlyOnceWith(call.target));
});

it("sends the open composer's tighter permissions to a call that replaces its own", async () => {
  const source = threadWithHistory("thread-voice-move-source", 1);
  const destination = threadWithHistory("thread-voice-move-destination", 1);
  const from = scopeThreadRef(ENVIRONMENT_ID, source.id);
  const to = scopeThreadRef(ENVIRONMENT_ID, destination.id);
  using _environment = installFakeEnvironment([source, destination]);
  const feed = Promise.withResolvers<Queue.Enqueue<LiveVoiceEvent>>();
  using _feed = answerRpc(WS_METHODS.liveVoiceSubscribe, () =>
    Stream.callback<LiveVoiceEvent>((queue) => Effect.sync(() => feed.resolve(queue))),
  );
  using _prepare = answerRpc(WS_METHODS.liveVoicePrepare, () => Effect.succeed({ prepared: true }));
  using _start = answerRpc(WS_METHODS.liveVoiceStart, ({ threadId }: LiveVoiceStartInput) =>
    Effect.succeed({ callId: threadId, answerSdp: "answer" }),
  );
  using _stop = answerRpc(WS_METHODS.liveVoiceStop, () => Effect.succeed({ stopped: true }));
  const configure = vi.fn((_input: LiveVoiceConfigureInput) =>
    Effect.succeed({ configured: true }),
  );
  using _configure = answerRpc(WS_METHODS.liveVoiceConfigure, configure);
  const context = new AudioContext();
  await using _audio = { [Symbol.asyncDispose]: () => context.close() };
  using _microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async () => context.createMediaStreamDestination().stream);
  using _ice = vi
    .spyOn(RTCPeerConnection.prototype, "iceGatheringState", "get")
    .mockReturnValue("complete");
  using _offer = vi
    .spyOn(RTCPeerConnection.prototype, "setLocalDescription")
    .mockImplementation(async function (this: RTCPeerConnection) {
      this.dispatchEvent(new Event("icegatheringstatechange"));
    });
  using _answer = vi.spyOn(RTCPeerConnection.prototype, "setRemoteDescription").mockResolvedValue();
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${destination.id}`);
  await expect.element(screen.getByText(`Answer 0 for ${destination.id}.`)).toBeVisible();
  await using _calls = {
    [Symbol.asyncDispose]: async () => {
      await liveVoiceCalls.stop(from);
      await liveVoiceCalls.stop(to);
    },
  };
  await act(async () => {
    await liveVoiceCalls.start(to);
    await liveVoiceCalls.start(from);
  });
  const on = (threadId: ThreadId, callId: string) =>
    ({ threadId, callId, status: "active", handoffs: [] }) as const;
  const events = await feed.promise;
  Queue.offerUnsafe(events, {
    type: "snapshot",
    calls: [on(from.threadId, from.threadId), on(to.threadId, to.threadId)],
  });
  await vi.waitFor(() => expect(liveVoiceCalls.serverCall(to)?.callId).toBe(to.threadId));
  await act(() => useComposerDraftStore.getState().setRuntimeMode(to, "approval-required"));
  const tighter = expect.objectContaining({
    threadId: to.threadId,
    handoffConfig: expect.objectContaining({ runtimeMode: "approval-required" }),
  });
  await vi.waitFor(() => expect(configure).toHaveBeenLastCalledWith(tighter, ENVIRONMENT_ID));
  configure.mockClear();

  Queue.offerUnsafe(events, {
    type: "snapshot",
    calls: [on(to.threadId, from.threadId)],
  });
  await vi.waitFor(() => expect(liveVoiceCalls.serverCall(to)?.callId).toBe(from.threadId));
  await vi.waitFor(() =>
    expect(configure).toHaveBeenCalledExactlyOnceWith(tighter, ENVIRONMENT_ID),
  );
});

it("sends tighter live call permissions from the composer under Settings", async () => {
  const thread = threadWithHistory("thread-voice-under-settings", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  await call.show({});
  using configure = vi.spyOn(liveVoiceCalls, "configure");
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();
  await vi.waitFor(() => expect(configure).toHaveBeenCalled());

  await act(() => screen.router.navigate({ to: "/settings/voice" }));
  await expect.element(page.getByRole("switch", { name: "Enable live voice" })).toBeChecked();
  configure.mockClear();
  await act(() =>
    useComposerDraftStore.getState().setRuntimeMode(call.target, "approval-required"),
  );
  const tighter = expect.objectContaining({ runtimeMode: "approval-required" });
  expect(configure).toHaveBeenCalledWith(call.target, tighter, tighter);
});

it("returns to the same Call button when the call ends", async () => {
  const thread = threadWithHistory("thread-voice-dropped", 1);
  using _environment = installFakeEnvironment([thread]);
  using call = fakeLiveVoiceCall(thread.id);
  using start = vi.spyOn(liveVoiceCalls, "start").mockResolvedValue(undefined);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await call.show({});
  await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();
  await call.show(null);
  await userEvent.click(screen.getByRole("button", { name: "Start call" }));
  expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(call.target));
});

it("speaks plain text to a live call and gives other work to the thread", async () => {
  const thread = threadWithHistory("thread-voice-text", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  using call = fakeLiveVoiceCall(thread.id);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = screen.getByTestId("composer-editor");
  await expect.element(screen.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await call.show({});
  const sentToThread = () =>
    dispatchedCommands().filter((command) => command.type === "message.dispatch");
  const submitToThread = screen.getByRole("button", { name: "Submit message" });

  await userEvent.click(editor);
  await insertText("Use port 4000");
  await expect.element(screen.getByRole("button", { name: "Send to call" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(call.sendText).toHaveBeenCalledExactlyOnceWith(call.target, "Use port 4000"),
  );
  expect(readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, thread.id))).toBe("");
  expect(sentToThread()).toEqual([]);

  // There is no turn to steer, so the other way to send reaches the call too.
  await insertText("And be quick");
  await userEvent.click(screen.getByRole("button", { name: "Send to call" }), {
    modifiers: [/Mac/i.test(navigator.platform) ? "Meta" : "Control"],
  });
  await vi.waitFor(() =>
    expect(call.sendText).toHaveBeenLastCalledWith(call.target, "And be quick"),
  );

  // A message the call did not take comes back.
  call.sendText.mockRejectedValueOnce(new Error("The call did not take that message."));
  await insertText("And port 5000");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("The call did not get your message")).toBeVisible();
  await expect.element(editor).toHaveTextContent("And port 5000");

  // On hold, the composer writes to the thread again.
  await call.show({ state: "held" });
  await expect.element(submitToThread).toBeEnabled();
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  const [heldCallMessage] = await vi.waitFor(() => {
    const messages = sentToThread();
    expect(messages.map((message) => message.text)).toEqual(["And port 5000"]);
    return messages;
  });
  // The fake server accepts dispatches without streaming the run that frees the composer.
  const previousRun = thread.runs[0]!;
  pushThreadEvent({
    id: EventId.make("held-call-run-completed"),
    type: "run.created",
    threadId: thread.id,
    occurredAt: previousRun.requestedAt,
    payload: {
      ...previousRun,
      id: RunId.make("held-call-run"),
      ordinal: previousRun.ordinal + 1,
      userMessageId: heldCallMessage!.messageId,
    },
  });
  // The fake run clears the busy UI independently of the dispatch promise's send guard.
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await vi.waitFor(() => {
    expect(draftSendState(scopedThreadKey(ref)).sendInFlight.current).toBe(false);
    expect(readComposerDraftPrompt(ref)).toBe("");
  });
  await expect.element(editor).not.toHaveTextContent("And port 5000");
  await call.show({});
  await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();

  // The call cannot see an image, so its message goes to the thread as usual.
  const files = new DataTransfer();
  files.items.add(new File([PNG], "screen.png", { type: "image/png" }));
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  )!;
  input.files = files.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await expect.element(screen.getByRole("button", { name: "Preview screen.png" })).toBeEnabled();
  await userEvent.click(editor);
  await insertText("What is wrong here?");
  // The image alone enables submit before Lexical has committed the question.
  await vi.waitFor(() => expect(readComposerDraftPrompt(ref)).toContain("What is wrong here?"));
  await submitToThread.click();
  await vi.waitFor(() =>
    expect(sentToThread()).toEqual([
      heldCallMessage,
      expect.objectContaining({
        text: expect.stringContaining("What is wrong"),
        attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      }),
    ]),
  );
  expect(call.sendText).toHaveBeenCalledTimes(3);
  expect(call.setHeld).not.toHaveBeenCalled();
});

/** The server's end of a streaming call, which the test plays. */
class StreamingCallSocket extends EventTarget {
  readyState = 0;
  readonly sent: unknown[] = [];
  send(frame: unknown) {
    this.sent.push(typeof frame === "string" ? JSON.parse(frame) : "audio");
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  say(event: StreamingVoiceEvent) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

it("runs a streaming call from the same button, and leaves nothing open after it", async () => {
  const thread = coldClaudeThread("thread-voice-streaming");
  const elsewhere = threadWithHistory("thread-voice-elsewhere", 1);
  using _environment = installFakeEnvironment([thread, elsewhere], {
    acceptCommands: true,
    // Such a call needs no Codex account. The thread's own mode is one that this provider lacks.
    providers: [
      { ...CLAUDE_PROVIDER, supportedRuntimeModes: ["approval-required", "auto"] },
      CODEX_PROVIDER,
    ],
    capabilities: { streamingVoice: true },
    settings: { liveVoiceEngine: "streaming" },
  });
  const fetchEnvironment = globalThis.fetch;
  using _fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) =>
      String(input instanceof Request ? input.url : input).includes("websocket-ticket/media")
        ? Response.json({ ticket: "ticket", expiresAt: "2099-01-01T00:00:00.000Z" })
        : fetchEnvironment(input, init),
    );
  const room = new AudioContext();
  await using _room = { [Symbol.asyncDispose]: () => room.close() };
  const microphone = () => room.createMediaStreamDestination().stream;
  const contexts: AudioContext[] = [];
  using _context = stubGlobal(
    "AudioContext",
    class extends AudioContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        contexts.push(this);
      }
    },
  );
  const allClosed = () => contexts.length > 0 && contexts.every(({ state }) => state === "closed");
  const permission = Promise.withResolvers<MediaStream>();
  using ask = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockReturnValueOnce(permission.promise);
  await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(screen.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const startCall = screen.getByRole("button", { name: "Start call" });
  const endCall = screen.getByRole("button", { name: "End call" });
  const sockets: { readonly url: string; readonly socket: StreamingCallSocket }[] = [];
  using _socket = stubGlobal(
    "WebSocket",
    class extends StreamingCallSocket {
      constructor(url: string) {
        super();
        sockets.push({ url, socket: this });
      }
    },
  );

  await userEvent.click(startCall);
  expect(ask).toHaveBeenCalledExactlyOnceWith({ audio: STREAMING_VOICE_MICROPHONE });
  await userEvent.click(endCall);
  await vi.waitFor(() => expect(allClosed()).toBe(true));
  const late = microphone();
  permission.resolve(late);
  await vi.waitFor(() => expect(late.getAudioTracks()[0]!.readyState).toBe("ended"));
  expect(sockets).toEqual([]);

  const live = microphone();
  ask.mockResolvedValueOnce(live);
  await userEvent.click(startCall);
  await vi.waitFor(() => expect(sockets.length).toBe(1));
  const [{ socket, url }] = sockets as [(typeof sockets)[number]];
  expect(new URL(url).pathname).toBe("/ws/live-voice");
  socket.open();
  expect(socket.sent).toEqual([
    expect.objectContaining({
      type: "start",
      threadId: thread.id,
      runConfig: expect.objectContaining({ runtimeMode: "approval-required" }),
    }),
  ]);
  socket.say({ type: "ready", callId: "call" });
  await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();
  await vi.waitFor(() => expect(socket.sent).toContain("audio"));
  socket.say({ type: "transcript-final", text: "How is the build?" });
  socket.say({ type: "reply-started", replyId: "reply" });
  const messageId = MessageId.make("answer");
  socket.say({ type: "reply-text", replyId: "reply", delta: "The build is green.", messageId });
  await expect.element(screen.getByText("How is the build?")).toBeVisible();
  const spoken = screen.getByText("The build is green.");
  await expect.element(spoken).toBeVisible();
  const saved = thread.items.find((item) => item.type === "assistant_message")!;
  pushThreadEvent({
    id: EventId.make("answer-saved"),
    type: "turn-item.updated",
    threadId: thread.id,
    occurredAt: saved.updatedAt,
    payload: {
      ...saved,
      id: TurnItemId.make("answer"),
      messageId,
      ordinal: 10,
      text: "Green: **12** jobs.",
    },
  });
  await expect.element(screen.getByText("Green: 12 jobs.")).toBeVisible();
  await expect.element(spoken).not.toBeInTheDocument();

  // What the composer shows counts for the next thing said, not only for the next call.
  const pick = (runtimeMode: RuntimeMode) =>
    act(() =>
      useComposerDraftStore
        .getState()
        .setRuntimeMode(scopeThreadRef(ENVIRONMENT_ID, thread.id), runtimeMode),
    );
  const configured = (from: StreamingCallSocket) =>
    from.sent.flatMap((frame) => {
      const { runConfig, type } = frame as Partial<
        Extract<StreamingVoiceCommand, { type: "configure" }>
      >;
      return type === "configure" ? [runConfig?.runtimeMode] : [];
    });
  await pick("auto");
  await vi.waitFor(() => expect(configured(socket)).toEqual(["auto"]));
  await pick("full-access");
  await vi.waitFor(() => expect(configured(socket)).toEqual(["auto", "approval-required"]));
  socket.say({ type: "error", message: "Rate limit reached" });
  await expect
    .element(page.getByText("The call goes on, but your last request failed"))
    .toBeVisible();

  // Another call takes the place of this one. The composer stays where it is, and what it shows
  // counts for that call too.
  ask.mockResolvedValueOnce(microphone());
  const replacing = liveVoiceCalls.start({
    environmentId: ENVIRONMENT_ID,
    threadId: elsewhere.id,
    handoffConfig: {
      modelSelection: thread.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
  });
  await vi.waitFor(() => expect(sockets.length).toBe(2));
  const next = sockets[1]!.socket;
  next.open();
  next.say({ type: "ready", callId: "next" });
  await replacing;
  next.say({ type: "switched", threadId: thread.id });
  expect(next.sent.filter((frame) => frame !== "audio").at(-1)).toMatchObject({
    type: "configure",
    threadId: thread.id,
    runConfig: { runtimeMode: "approval-required" },
  });
  expect(live.getAudioTracks()[0]!.readyState).toBe("ended");
  expect(socket.sent.at(-1)).toEqual({ type: "stop" });
  socket.say({ type: "closed" });
  await expect.element(screen.getByRole("button", { name: "End call" })).toBeVisible();

  const selected = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
  next.say({
    type: "model-pick",
    threadId: thread.id,
    pick: { commandId: CommandId.make("voice-pick"), selection: selected },
  });
  await vi.waitFor(() =>
    expect(next.sent.filter((frame) => frame !== "audio").at(-1)).toMatchObject({
      type: "configure",
      threadId: thread.id,
      runConfig: { modelSelection: selected },
    }),
  );
  await expect.element(screen.getByRole("button", { name: /GPT-5.5/ })).toBeVisible();
  next.say({ type: "switched", threadId: elsewhere.id });
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
        ?.activeProvider ?? null,
    ).toBeNull(),
  );
  next.say({ type: "switched", threadId: thread.id });
  await expect
    .element(screen.getByRole("button", { name: "Claude Opus 4.6", exact: true }))
    .toBeVisible();
  next.say({
    type: "model-pick",
    threadId: thread.id,
    pick: { commandId: CommandId.make("voice-pick-after-return"), selection: selected },
  });
  await expect.element(screen.getByRole("button", { name: /GPT-5.5/ })).toBeVisible();

  // The engine cannot take typed text, so it goes to the thread as without a call.
  await userEvent.click(screen.getByTestId("composer-editor"));
  await insertText("Use port 4000");
  await userEvent.click(screen.getByRole("button", { name: "Submit message" }));
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().flatMap((command) =>
        command.type === "message.dispatch" ? [command.text] : [],
      ),
    ).toEqual(["Use port 4000"]),
  );
  expect(dispatchedCommands().find(({ type }) => type === "message.dispatch")).toMatchObject({
    modelSelection: selected,
  });

  await userEvent.click(endCall);
  expect(next.sent.at(-1)).toEqual({ type: "stop" });
  next.say({ type: "closed" });
  await expect.element(startCall).toBeVisible();
  expect(sockets.map((opened) => opened.socket.readyState)).toEqual([3, 3]);
  await vi.waitFor(() => expect(allClosed()).toBe(true));
});

const SIGNED_OUT_CODEX = {
  ...CODEX_PROVIDER,
  status: "error",
  auth: { status: "unauthenticated" },
};
const UNINSTALLED_CODEX = {
  ...CODEX_PROVIDER,
  installed: false,
  status: "error",
  auth: { status: "unknown" },
};

it.each([
  { offer: "a call", codex: [CODEX_PROVIDER] },
  { offer: "a call", codex: [SIGNED_OUT_CODEX, { ...CODEX_PROVIDER, instanceId: "codex_home" }] },
  { offer: "a sign-in", codex: [SIGNED_OUT_CODEX] },
  {
    // The pool itself still reads as ready, with a sign-in it cannot tell.
    offer: "a sign-in",
    codex: [
      SIGNED_OUT_CODEX,
      { ...UNINSTALLED_CODEX, instanceId: "codex_home" },
      { ...CODEX_PROVIDER, instanceId: "codex_auto", auth: { status: "unknown" } },
    ],
  },
  { offer: "nothing with the setting off", codex: [CODEX_PROVIDER], liveVoiceEnabled: false },
  { offer: "nothing without Codex", codex: [] },
  { offer: "nothing without Codex installed", codex: [UNINSTALLED_CODEX] },
])(
  "a Claude thread offers $offer beside the microphone",
  async ({ offer, codex, liveVoiceEnabled = true }) => {
    const thread = {
      ...threadWithHistory("thread-voice-claude", 1),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    };
    using _environment = installFakeEnvironment([thread], {
      providers: [CLAUDE_PROVIDER, ...codex],
      settings: {
        liveVoiceEnabled,
        providerInstances: {
          codex_home: { driver: "codex" },
          codex_auto: { driver: "codex", config: { autoPoolMemberIds: ["codex", "codex_home"] } },
        },
      },
    });
    await using screen = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    await expect.element(screen.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
    const call = screen.getByRole("button", { name: "Start call" });
    if (offer === "a call") await expect.element(call).not.toHaveAttribute("aria-disabled");
    else if (offer === "a sign-in") {
      await expect.element(call).toHaveAttribute("aria-disabled", "true");
      await expect
        .element(call)
        .toHaveAccessibleDescription("Sign in to Codex in Settings to start a call");
    } else await expect.element(call).not.toBeInTheDocument();
  },
);

/** Without the app's styles, the layer behind the Settings dialog lies over it. */
function clickThroughDialogBackdrop(): Disposable {
  const styles = document.createElement("style");
  styles.textContent = "[data-base-ui-inert] { pointer-events: none }";
  document.head.append(styles);
  return { [Symbol.dispose]: () => styles.remove() };
}

it("keeps live voice settings together in Voice settings", async () => {
  using _environment = installFakeEnvironment([], {
    providers: [
      CODEX_PROVIDER,
      { ...CODEX_PROVIDER, instanceId: "codex_auto", displayName: "Codex Auto" },
    ],
    settings: {
      providerInstances: {
        codex: { driver: "codex" },
        codex_auto: { driver: "codex", config: { autoPoolMemberIds: ["codex"] } },
      },
    },
  });
  const patches: unknown[] = [];
  using _update = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { readonly patch: Record<string, unknown> }) => {
      patches.push(patch);
      return Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...patch });
    },
  );
  using _styles = clickThroughDialogBackdrop();
  await page.viewport(1280, 900);
  await using _app = await openApp("/settings/voice");
  const choose = async (picker: string, option: string) => {
    await userEvent.click(page.getByRole("combobox", { name: picker }));
    await userEvent.click(page.getByRole("option", { name: option, exact: true }));
  };
  await expect.element(page.getByRole("switch", { name: "Enable live voice" })).toBeChecked();
  await expect
    .element(page.getByRole("combobox", { name: "Call account" }))
    .toHaveTextContent("Automatic (Codex Auto)");
  await choose("Call account", "Codex Auto");
  await userEvent.click(page.getByRole("combobox", { name: "Requested model" }));
  const models = page.getByRole("option");
  await expect.element(models.first()).toBeVisible();
  expect(models.elements().map((option) => option.textContent)).toEqual([
    "Codex default",
    "gpt-live-1.2-codex",
    "Custom",
  ]);
  await userEvent.click(models.nth(2));
  await userEvent.fill(
    page.getByRole("textbox", { name: "Custom requested model" }),
    " gpt-live-test ",
  );
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(patches).toEqual([
      { liveVoiceProviderInstanceId: "codex_auto" },
      { liveVoiceModel: "gpt-live-test" },
    ]),
  );
  await choose("Requested model", "Codex default");
  (page.getByRole("switch", { name: "Enable live voice" }).element() as HTMLElement).focus();
  await userEvent.keyboard(" ");
  await vi.waitFor(() =>
    expect(patches.slice(2)).toEqual([{ liveVoiceModel: null }, { liveVoiceEnabled: false }]),
  );
  await expect
    .element(page.getByRole("combobox", { name: "Call account" }))
    .not.toBeInTheDocument();
});

it("shows the voice each account a call can use has saved in ChatGPT, and that they differ", async () => {
  const account = (instanceId: string, displayName: string) => ({
    ...CODEX_PROVIDER,
    instanceId,
    displayName,
  });
  using _environment = installFakeEnvironment([], {
    providers: [
      account("codex", "Home"),
      account("codex_work", "Work"),
      account("codex_spare", "Spare"),
      account("codex_alone", "Alone"),
      account("codex_auto", "Codex Auto"),
    ],
    settings: {
      providerInstances: {
        codex: { driver: "codex" },
        codex_work: { driver: "codex" },
        codex_spare: { driver: "codex" },
        codex_alone: { driver: "codex" },
        codex_auto: {
          driver: "codex",
          config: { autoPoolMemberIds: ["codex", "codex_work", "codex_spare"] },
        },
      },
    },
  });
  const maple = { id: "maple", name: "Maple" };
  let work = { id: "breeze", name: "Breeze" };
  let alone = { id: "sol", name: "Sol" };
  const read = vi.fn((_input: { readonly fresh?: boolean }) =>
    Effect.succeed({
      accounts: [
        { providerInstanceId: "codex", voice: maple },
        { providerInstanceId: "codex_work", voice: work },
        { providerInstanceId: "codex_spare", voice: maple },
        { providerInstanceId: "codex_alone", voice: alone },
      ],
    }),
  );
  using _voices = answerRpc(WS_METHODS.liveVoiceAccountVoices, read);
  using _styles = clickThroughDialogBackdrop();
  await page.viewport(1280, 900);
  await using _app = await openApp("/settings/voice");
  await expect.element(page.getByText("Accounts differ")).toBeVisible();
  const list = page.getByLabelText("Voice by account");
  await expect.element(list).toHaveTextContent("HomeMapleWorkBreezeSpareMapleAloneSol");

  // Aligned in ChatGPT, then checked again.
  work = alone = maple;
  await userEvent.click(page.getByRole("button", { name: "Check voices again" }));
  await expect.element(page.getByText("Maple on all 4 accounts")).toBeVisible();
  await expect.element(list).not.toBeInTheDocument();
  expect(read.mock.calls.map(([input]) => input.fresh === true)).toEqual([false, true]);
});

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("asset requests a test left unanswered, queued ones too, do not hold up the next test", async () => {
  const thread = threadWithHistory("asset-queue", 1);
  const assetUrl = (attachmentId: string) =>
    assetEnvironment.createUrl({
      environmentId: ENVIRONMENT_ID,
      input: { resource: { _tag: "attachment", attachmentId } },
    });
  // The client asks for six at a time, so two more waves queue behind the first.
  const ids = Array.from({ length: 18 }, (_, index) => `left-${index}`);
  using mounts = new DisposableStack();
  {
    using _environment = installFakeEnvironment([thread]);
    await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    for (const id of ids) mounts.defer(appAtomRegistry.mount(assetUrl(id)));
  }
  // What the runner does between two tests.
  await commands.resetPointer();

  using _environment = installFakeEnvironment([thread]);
  const asked: string[] = [];
  using _answer = answerRpc(WS_METHODS.assetsCreateUrl, (input: AssetCreateUrlInput) => {
    if (input.resource._tag === "attachment") asked.push(input.resource.attachmentId);
    return Effect.succeed({ relativeUrl: "/next", expiresAt: 0 });
  });
  mounts.defer(appAtomRegistry.mount(assetUrl("next")));
  await vi.waitFor(() => expect(appAtomRegistry.get(assetUrl("next"))._tag).toBe("Success"));
  expect(asked).toEqual(["next"]);
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  const heldFork = Promise.withResolvers<void>();
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => {
      if (!holdFork || command.type !== "thread.fork") return false;
      heldFork.resolve();
      return true;
    },
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await expect.element(sideChatTabs).toHaveLength(openTabs);
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", ...fields }),
    );
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await heldFork.promise;
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it("keeps the transcript readable while a seal disables the composer", async () => {
  const thread = {
    ...threadWithHistory("thread-sealed", 1),
    delegationSealedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect
    .element(page.getByText("This delegated thread is sealed and read-only."))
    .toBeVisible();
  await expect.element(page.getByText(/Answer 0 for thread-sealed/)).toBeVisible();
  expect(page.getByTestId("composer-editor").element().closest("[inert]")).not.toBeNull();
  expect(dispatchedCommands().filter(({ type }) => type === "message.dispatch")).toEqual([]);
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const modelSelection = {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  };
  const thread = threadWithHistory(threadId, 3, modelSelection);
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, modelSelection, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [run] };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});
