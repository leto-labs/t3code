import { countTextEdges, panePixels } from "../../../test/stageCapture";
import { StagePaneSplit } from "../chat/StagePaneSplit";
import { captureStage } from "../chat/stageScreenshot";
import { measureStageViewport } from "../chat/stageViewport";
import * as stageState from "../../state/stage";
import type { StageFileItem } from "@t3tools/contracts/stage";
import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectReadFileError, type ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { StrictMode, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { isMacPlatform } from "~/lib/utils";
import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  readError: null as ProjectReadFileError | null,
  fileRefresh: vi.fn(),
  optimistic: null as ProjectReadFileResult | null,
  optimisticListeners: new Set<() => void>(),
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetUrlForRevision: null as
    | ((revision: string | null | undefined) => import("~/assets/assetUrls").AssetUrlState)
    | null,
  assetResources: [] as Array<import("@t3tools/contracts/assets").AssetResource>,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  diffWorkersReady: true,
}));

vi.mock(import("../../state/stage"), { spy: true });

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  readPreparedConnection: () => ({ httpBaseUrl: "http://environment.test" }) as never,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.writeFile) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: (
    _environmentId: unknown,
    resource: import("@t3tools/contracts/assets").AssetResource | null,
    revision?: string | null,
  ) => {
    if (resource) state.assetResources.push(resource);
    return state.assetUrlForRevision ? state.assetUrlForRevision(revision) : state.assetUrl;
  },
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((path: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/${path}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: ({
    onRefreshSelectedFile,
    onSelectedFilesChange,
  }: {
    onRefreshSelectedFile?: () => void;
    onSelectedFilesChange?: (paths: readonly string[]) => void;
  }) => (
    <div role="tree">
      <button
        type="button"
        onClick={() => onSelectedFilesChange?.(["a.txt", "docs/b.txt", "c.txt"])}
      >
        Select three files
      </button>
      {onRefreshSelectedFile ? (
        <button type="button" onClick={onRefreshSelectedFile}>
          Refresh workspace files
        </button>
      ) : null}
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  // Like the real provider, a pool that is still starting unmounts the viewer it wraps.
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <>{state.diffWorkersReady ? children : null}</>
  ),
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => {
    // Like the real query, an unsaved edit re-renders the panel and wins over the read.
    const optimistic = useSyncExternalStore(
      (listener) => {
        state.optimisticListeners.add(listener);
        return () => state.optimisticListeners.delete(listener);
      },
      () => state.optimistic,
    );
    return {
      data: optimistic ?? state.file,
      error: null,
      isPending: false,
      readError: state.readError,
      isNotFile: false,
      isFile: true,
      changedOnDisk: false,
      isOverwriting: false,
      refresh: state.fileRefresh,
    };
  },
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFile: () =>
    state.optimistic && {
      saved: false,
      data: state.optimistic,
      replaces: [],
      changedOnDisk: false,
    },
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
    for (const listener of state.optimisticListeners) listener();
  },
  confirmProjectFileQueryData: () => true,
}));

import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import FilePreviewPanel from "./FilePreviewPanel";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.readError = null;
  state.fileRefresh.mockReset();
  state.optimistic = null;
  state.assetUrl = { _tag: "Loading" };
  state.assetUrlForRevision = null;
  state.assetResources = [];
  state.openedBrowserUrls = [];
  state.diffWorkersReady = true;
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return {
    [Symbol.dispose]() {
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(
  truncated: boolean,
  contents = "- [ ] Keep the rest of this file\n",
  relativePath = "tasks.md",
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview(relativePath);
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  reveal: { line: number; requestId: number } | null = null,
  thread = threadRef,
  reportStageSelection = false,
  stage: Partial<StageFileItem> & { compact?: boolean; treeCollapsed?: boolean } = {},
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={thread}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      revealLine={reveal?.line ?? null}
      reportStageSelection={reportStageSelection}
      highlight={stage.highlight}
      highlights={stage.highlights}
      dimOthers={stage.dimOthers}
      foldedRanges={stage.foldedRanges}
      reveal={stage.reveal}
      compact={stage.compact ?? false}
      treeCollapsed={stage.treeCollapsed ?? false}
      revealRequestId={reveal?.requestId ?? 0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

/** What is painted as quoted code, in the order of the file. */
const quotedText = () =>
  [...(CSS.highlights.get("t3-stage-quote") ?? [])].map((range) => (range as Range).toString());

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("types where the user clicked in a file shown in another window", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const frame = document.createElement("iframe");
    frame.style.cssText = "width: 700px; height: 400px";
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const popoutWin = frame.contentWindow!;
    const popoutDoc = frame.contentDocument!;
    // As a pop-out does, so nodes keep this page's prototypes.
    popoutDoc.createElement = document.createElement.bind(document);
    const style = document.createElement("style");
    style.textContent = appCss;
    popoutDoc.head.append(style);
    const contents = "const alpha = 1;\nconst bravo = 2;\n";
    state.file = {
      relativePath: "server.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popoutWin}>
          <div style={{ display: "flex", flexDirection: "column", height: "400px" }}>
            {filePreview("server.ts")}
          </div>
        </OwnerWindowContext>,
        popoutDoc.body,
      ),
    );
    const content = await vi.waitFor(() => {
      const element = popoutDoc
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
      expect(element).toBeTruthy();
      return element!;
    });
    const line = content.querySelector<HTMLElement>('[data-line="2"]')!;
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const popout = frame.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    // Past the end of the line's text, which puts the caret after its last character.
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: outer.left + popout.left + box.left + 300,
        y: outer.top + popout.top + box.top + box.height / 2,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    await vi.waitFor(() => expect(content.matches(":focus")).toBe(true));
    await userEvent.keyboard("xy");
    await vi.waitFor(() => expect(content.textContent).toContain("const bravo = 2;xy"));
  });

  it("does not undo a reload from disk back over the reloaded file", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    await screen.rerender(file("const server = 2;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 2"));

    editor()!.focus();
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    expect(state.optimistic?.contents ?? "const server = 2;\n").toBe("const server = 2;\n");
    expect(editor()?.textContent).toContain("server = 2");
  });

  it("does not rewrite a file with mixed line endings reloaded from disk", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const editor = () =>
      [...document.querySelectorAll("*")]
        .map((element) => element.shadowRoot?.querySelector<HTMLElement>("[data-content]"))
        .find((content) => content != null);

    await using screen = await render(file("const server = 1;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("server = 1"));
    // The editor reports one line ending for the whole file.
    await screen.rerender(file("const server = 2;\r\nconst port = 3;\n"));
    await vi.waitFor(() => expect(editor()?.textContent).toContain("port = 3"));
    expect(state.optimistic).toBeNull();

    await vi.waitFor(() => expect(editor()?.getAttribute("contenteditable")).toBe("true"));
    await userEvent.click(editor()!);
    await userEvent.keyboard("{Control>}{Home}{/Control}x");
    await vi.waitFor(() => expect(editor()?.textContent).toContain("xconst server"));
    expect(state.optimistic?.contents).toContain("xconst server");
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}",
    );
    await vi.waitFor(() =>
      expect(state.optimistic?.contents).toBe("const server = 2;\r\nconst port = 3;\n"),
    );
  });

  it("drops a comment draft whose line a reload from disk removed, so lines can be commented again", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const file = (contents: string) => {
      state.file = {
        relativePath: "server.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return filePreview("server.ts");
    };
    const lineNumber = (line: number) =>
      [...document.querySelectorAll("*")]
        .map((element) =>
          element.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`),
        )
        .find((cell) => cell != null);

    await using screen = await render(file("const a = 1;\nconst b = 2;\nconst c = 3;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeDefined());
    await userEvent.click(lineNumber(3)!);
    await screen.getByRole("textbox", { name: "Comment on lines L3" }).fill("Unsent note");

    await screen.rerender(file("const a = 1;\n"));
    await vi.waitFor(() => expect(lineNumber(3)).toBeUndefined());
    await userEvent.click(lineNumber(1)!);
    await expect
      .element(screen.getByRole("textbox", { name: "Comment on lines L1" }))
      .toBeInTheDocument();
  });
});

describe("source file line selection", () => {
  it("selects the dragged line numbers in another window", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const frame = document.createElement("iframe");
    frame.style.cssText = "width: 800px; height: 600px";
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const popout = frame.contentDocument!;
    const { PointerEvent: PopoutPointerEvent } = frame.contentWindow as Window & typeof globalThis;
    // A thread pop-out makes its nodes with the main window's document.
    popout.createElement = document.createElement.bind(document);
    const container = document.createElement("div");
    container.style.cssText = "display: flex; height: 600px";
    popout.body.append(container);

    state.file = {
      relativePath: "server.ts",
      contents: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
      byteLength: 39,
      truncated: false,
    };
    await using screen = await render(filePreview("server.ts"), { container });
    const lineNumber = (line: number) =>
      container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`);
    await vi.waitFor(() => expect(lineNumber(3)).toBeTruthy());
    const point = (type: string, line: number) => {
      const cell = lineNumber(line)!;
      const box = cell.getBoundingClientRect();
      return act(() => {
        cell.dispatchEvent(
          new PopoutPointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            pointerId: 1,
            pointerType: "mouse",
            clientX: box.x + box.width / 2,
            clientY: box.y + box.height / 2,
          }),
        );
      });
    };
    await point("pointerdown", 1);
    await point("pointermove", 3);
    await point("pointerup", 3);

    await vi.waitFor(() =>
      expect(screen.container.querySelector("textarea")?.getAttribute("aria-label")).toBe(
        "Comment on lines L1 to L3",
      ),
    );
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it("returns a file opened from a line link to where it was scrolled after the panel remounts", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const linkedFile = () => {
      state.file = {
        relativePath: "linked.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview("linked.ts", null, { line: 200, requestId: 1 })}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(linkedFile());
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThan(1000));
    // A wheel event is how the user takes the scroll position over from the reveal.
    scroller()!.dispatchEvent(new WheelEvent("wheel"));
    scroller()!.scrollTop = 9000;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(9000));

    await screen.rerender(<div />);
    await vi.waitFor(() => expect(scroller()).toBeNull());
    await screen.rerender(linkedFile());

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBeGreaterThan(0));
    expect(scroller()?.scrollTop).toBe(9000);
  });

  it("compares distant Stage highlights at their real line numbers and expands the gap", async () => {
    using _settings = setup();
    const relativePath = "/outside/notes.txt";
    const contents = Array.from({ length: 483 }, (_, i) =>
      i === 1 ? "\x1b[31mred" : `line ${i + 1}`,
    ).join("\n");
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
    const highlights = [
      { startLine: 10, endLine: 20 },
      { startLine: 409, endLine: 417 },
    ];
    const foldedRanges = [{ startLine: 24, endLine: 405 }];
    await using screen = await render(
      <div data-stage-pane="1" data-stage-item="file:notes.txt">
        <style>{appCss}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 800, display: "flex", flexDirection: "column" }}
        >
          {filePreview(relativePath, null, null, threadRef, false, {
            highlight: highlights[0]!,
            highlights,
            foldedRanges,
          })}
        </div>
      </div>,
    );
    await vi.waitFor(() =>
      expect(measureStageViewport(screen.container, null)?.panes[0]).toMatchObject({
        visibleHighlights: highlights,
        foldedRanges,
      }),
    );
    const viewer = screen.container.querySelector("diffs-container")!.shadowRoot!;
    expect(viewer.querySelector('[data-line="25"]')).toBeNull();
    const signal = new AbortController().signal;
    expect(await captureStage(window, { scope: "pane", pane: 2 }, signal)).toEqual({
      kind: "error",
      reason: "missing-pane",
    });
    const capture = await captureStage(window, { scope: "pane", pane: 1 }, signal);
    expect(capture).toMatchObject({ kind: "screenshot", itemId: "file:notes.txt" });
    if (capture.kind !== "screenshot") throw new Error("Missing pane capture");
    const image = new Image();
    image.src = "data:image/jpeg;base64," + capture.screenshot.data;
    await image.decode();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    expect(new Set(pixels).size).toBeGreaterThan(10);
    const fold = screen.getByRole("button", { name: "Expand folded lines (382)" });
    // The expander is in the line-number column, and the keyboard reaches it.
    expect(fold.element().closest("[data-gutter]")).not.toBeNull();
    (fold.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(measureStageViewport(screen.container, null)?.panes[0]?.foldedRanges).toEqual([]),
    );
    // A read-only file opens in the viewer it is in.
    expect(viewer.querySelector('[data-line="25"]')?.textContent).toContain("line 25");
    expect(screen.container.querySelector("diffs-container")!.shadowRoot).toBe(viewer);
  });

  it("folds a file with its syntax colors, marks and quotes, and copies what a fold hides", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const lines = Array.from({ length: 60 }, (_, i) => `const line${i + 1} = add(${i + 1}, "x");`);
    const contents = lines.join("\n");
    state.file = {
      relativePath: "sum.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const stage = (more: Partial<StageFileItem>) => (
      <div data-stage-pane="1" data-stage-item="file:sum.ts">
        <style>{appCss}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 800, display: "flex", flexDirection: "column" }}
        >
          {filePreview("sum.ts", null, null, threadRef, false, more)}
        </div>
      </div>
    );
    const row = (line: number) =>
      document
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-content] [data-line="${line}"]`);
    const colorOf = (line: number, text: string) => {
      const token = [...row(line)!.querySelectorAll("span")].findLast((it) =>
        it.textContent.includes(text),
      );
      return token && getComputedStyle(token).color;
    };
    const colors = (line: number) => ["const", "add", '"x"'].map((text) => colorOf(line, text));
    const marks = {
      highlight: { startLine: 3, endLine: 4 },
      highlights: [
        { startLine: 3, endLine: 4 },
        { startLine: 50, endLine: 50, text: 'add(50, "x")', startColumn: 16, endColumn: 28 },
      ],
    };
    await using screen = await render(stage(marks));
    await vi.waitFor(() => expect(new Set(colors(4)).size).toBe(3));
    const unfolded = colors(4);
    const folds = [
      { startLine: 1, endLine: 1 },
      { startLine: 7, endLine: 20 },
      { startLine: 21, endLine: 46 },
      { startLine: 55, endLine: 60 },
    ];
    await screen.rerender(stage({ ...marks, foldedRanges: folds }));
    await vi.waitFor(() => {
      expect(row(8)).toBeNull();
      // The same colors as in the editor.
      expect(colors(4)).toEqual(unfolded);
    });
    const background = (line: number) => getComputedStyle(row(line)!).backgroundColor;
    expect(background(3)).toBe(background(4));
    expect(background(3)).not.toBe(background(5));
    expect(quotedText()).toEqual(['add(50, "x")']);
    const measured = () => measureStageViewport(screen.container, null)?.panes[0];
    // Folds that touch are one row, and the lines keep their numbers.
    expect(measured()).toMatchObject({
      visibleHighlights: [
        { startLine: 3, endLine: 4 },
        { startLine: 50, endLine: 50 },
      ],
      foldedRanges: [folds[0], { startLine: 7, endLine: 46 }, folds[3]],
    });

    const selection = document.getSelection()!;
    selection.setBaseAndExtent(row(6)!, 0, row(47)!, 0);
    const copied = new DataTransfer();
    row(6)!.dispatchEvent(
      new ClipboardEvent("copy", {
        clipboardData: copied,
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    );
    expect(copied.getData("text/plain")).toBe(`${lines.slice(5, 46).join("\n")}\n`);

    await screen.getByRole("button", { name: "Expand folded lines (40)" }).click();
    await vi.waitFor(() => {
      expect(row(20)?.textContent).toContain("line20");
      expect(row(21)?.textContent).toContain("line21");
      expect(measured()?.foldedRanges).toEqual([folds[0], folds[3]]);
    });
  });

  it("draws folds again when a row made of two is opened in part, at the line the reader is at", async () => {
    using _settings = setup();
    const contents = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`).join("\n");
    state.file = {
      relativePath: "folds.txt",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const pane = (foldedRanges: StageFileItem["foldedRanges"]) => (
      <div data-stage-pane="1" data-stage-item="file:folds.txt">
        <style>{appCss}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 400, display: "flex", flexDirection: "column" }}
        >
          {filePreview("folds.txt", null, null, threadRef, false, { foldedRanges })}
        </div>
      </div>
    );
    const row = (line: number) =>
      document
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    await using screen = await render(
      pane([
        { startLine: 7, endLine: 20 },
        { startLine: 21, endLine: 46 },
        { startLine: 200, endLine: 220 },
      ]),
    );
    await expect
      .element(screen.getByRole("button", { name: "Expand folded lines (40)" }))
      .toBeVisible();
    const scroller = () =>
      screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
    const visible = () => measureStageViewport(screen.container, null)?.panes[0]?.visibleLines;
    // A nonzero anchor makes restoration after the remount observable.
    scroller().scrollTop =
      row(4)!.getBoundingClientRect().top - row(1)!.getBoundingClientRect().top;
    await vi.waitFor(() => expect(visible()?.startLine).toBe(4));

    // Another client had them as two, and opened one.
    const left = [
      { startLine: 21, endLine: 46 },
      { startLine: 200, endLine: 220 },
    ];
    await screen.rerender(pane(left));
    await vi.waitFor(() => {
      expect(row(10)?.textContent).toContain("row 10");
      expect(row(30)).toBeNull();
      expect(measureStageViewport(screen.container, null)?.panes[0]?.foldedRanges).toEqual(left);
      expect(visible()?.startLine).toBe(4);
    });

    // A wheel event releases the reveal guard holding the restored line in place.
    scroller().dispatchEvent(new WheelEvent("wheel"));
    scroller().scrollTop = 1500;
    await vi.waitFor(() => expect(visible()?.startLine).toBeGreaterThan(80));
    const top = visible()!.startLine;
    await screen.rerender(pane([{ startLine: 30, endLine: 46 }]));
    await vi.waitFor(() => {
      expect(measureStageViewport(screen.container, null)?.panes[0]?.foldedRanges).toEqual([
        { startLine: 30, endLine: 46 },
      ]);
      expect(visible()?.startLine).toBe(top);
    });
  });

  it.each([3, 1])("folds all %i lines of a file away and opens them again", async (count) => {
    using _settings = setup();
    const contents = Array.from({ length: count }, (_, i) => `row ${i + 1}`).join("\n");
    for (const relativePath of [`/outside/${count}.txt`, `${count}.txt`]) {
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      const fold = { startLine: 1, endLine: count };
      await using screen = await render(
        <div data-stage-pane="1" data-stage-item={`file:${relativePath}`}>
          <div
            data-right-panel-kept-surface
            style={{ height: 300, display: "flex", flexDirection: "column" }}
          >
            {filePreview(relativePath, null, null, threadRef, true, { foldedRanges: [fold] })}
          </div>
        </div>,
      );
      const button = screen.getByRole("button", { name: `Expand folded lines (${count})` });
      await expect.element(button).toBeVisible();
      expect(screen.container.querySelector("diffs-container")).toBeNull();
      const measured = () => measureStageViewport(screen.container, null)?.panes[0];
      expect(measured()).toMatchObject({ foldedRanges: [fold] });
      expect(measured()).not.toHaveProperty("visibleLines");
      await button.click();
      await vi.waitFor(() => {
        const root = screen.container.querySelector("diffs-container")?.shadowRoot;
        expect(root?.querySelectorAll("[data-content] [data-line]")).toHaveLength(count);
        expect(measured()?.foldedRanges).toEqual([]);
      });
    }
  });

  it("scales a folded file, its fold rows and its scroll offsets with the Stage", async () => {
    using _settings = setup();
    await page.viewport(1000, 700);
    const relativePath = "/outside/scaled.txt";
    const contents = Array.from({ length: 900 }, (_, i) => `row ${i + 1}`).join("\n");
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
    const folds = [
      { startLine: 5, endLine: 30 },
      { startLine: 500, endLine: 550 },
    ];
    const stage = (scale: number, foldedRanges = folds, line = 495) => (
      <div style={{ height: 500, display: "flex" }}>
        <style>{appCss}</style>
        <StagePaneSplit
          layoutKey="stage"
          columnRatios={[1]}
          rowRatios={[1]}
          codeFontPx={13 * scale}
          onChange={vi.fn()}
          attachRow={() => undefined}
          onPaneResize={vi.fn()}
          panes={[
            {
              key: 1,
              paneIndex: 1,
              itemId: `file:${relativePath}`,
              content: (
                <div data-right-panel-kept-surface className="flex min-h-0 flex-1 flex-col">
                  {filePreview(relativePath, null, { line, requestId: line }, threadRef, false, {
                    foldedRanges,
                    reveal: { line, alignment: "top", requestId: line },
                  })}
                </div>
              ),
            },
          ]}
        />
      </div>
    );
    await using screen = await render(stage(1));
    const root = () => screen.container.querySelector("diffs-container")!.shadowRoot!;
    const box = (selector: string) => root().querySelector(selector)!.getBoundingClientRect();
    const row = (line: number) => box(`[data-content] [data-line="${line}"]`);
    const size = (selector: string) =>
      Number.parseFloat(getComputedStyle(root().querySelector(selector)!).fontSize);
    const scroller = () =>
      screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
    const visible = () =>
      measureStageViewport(
        screen.container.querySelector<HTMLElement>("[data-stage-pane-split]")!,
        null,
      )?.panes[0]?.visibleLines;
    const heights = () => [
      row(496).top - row(495).top,
      box("[data-content] [data-expand-index]").height,
      // A fold row between two lines.
      row(551).top - row(499).bottom,
    ];
    await vi.waitFor(() => {
      expect(visible()?.startLine).toBe(495);
      expect(heights()).toEqual([20, 24, 24]);
    });
    expect(size("[data-separator-content]")).toBeCloseTo(11, 0);
    // The reader takes the scroll position over from the reveal.
    scroller().dispatchEvent(new WheelEvent("wheel"));

    await screen.rerender(stage(2));
    await vi.waitFor(() => {
      expect(heights()).toEqual([37, 37, 37]);
      expect(visible()?.startLine).toBe(495);
    });
    expect(["[data-line]", "[data-expand-button]"].map(size)).toEqual([26, 26]);
    expect(size("[data-separator-content]")).toBeCloseTo(22, 0);
    // The viewer's own geometry: 900 lines without 77 folded ones, two fold rows and its padding.
    expect(scroller().scrollHeight).toBe(823 * 37 + 2 * 37 + 8);
    await screen.rerender(stage(2, folds, 800));
    await vi.waitFor(() =>
      expect(Math.abs(row(800).top - scroller().getBoundingClientRect().top)).toBeLessThan(2),
    );
    scroller().dispatchEvent(new WheelEvent("wheel"));
    await screen.rerender(stage(1, folds, 800));
    await vi.waitFor(() => {
      expect(row(801).top - row(800).top).toBe(20);
      // The first whole line keeps its offset, so a row above it can come into view.
      expect(Math.abs(row(800).top - scroller().getBoundingClientRect().top)).toBeLessThan(20);
    });
  });

  it("captures code below the toolbar after scrolling a folded Rust file to distant highlights", async () => {
    using _settings = setup();
    await page.viewport(1000, 600);
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["rust"] });
    const contents = Array.from(
      { length: 1200 },
      (_, i) => `fn count_${i}() -> usize { 12345 }`,
    ).join("\n");
    state.file = {
      relativePath: "count.rs",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const highlights = [
      { startLine: 500, endLine: 501 },
      { startLine: 900, endLine: 901 },
    ];
    await using screen = await render(
      <div data-stage-pane="1" data-stage-item="file:count.rs" style={{ width: 900 }}>
        <style>{appCss}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 400, display: "flex", flexDirection: "column" }}
        >
          {filePreview("count.rs", null, null, threadRef, false, {
            highlight: highlights[0]!,
            highlights,
            foldedRanges: [{ startLine: 505, endLine: 896 }],
            reveal: { line: 500, requestId: 1, alignment: "upper" },
            treeCollapsed: true,
          })}
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      expect(measureStageViewport(screen.container, null)?.panes[0]?.visibleHighlights).toEqual(
        highlights,
      );
    });
    const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
    expect(scroller.scrollTop).toBeGreaterThan(5000);
    const pane = screen.container.querySelector("[data-stage-pane]")!.getBoundingClientRect();
    const box = scroller.getBoundingClientRect();
    const context = await panePixels();
    const pixels = context.getImageData(
      Math.round(box.left - pane.left) + 100,
      Math.round(box.top - pane.top) + 10,
      180,
      Math.floor(box.height) - 20,
    );
    expect(countTextEdges(pixels)).toBeGreaterThan(500);
  });

  it("keeps a quote's paint in a browser's own capture, and leaves the file's rows alone", async () => {
    using _settings = setup();
    // Wide enough that the line does not wrap.
    await page.viewport(1000, 600);
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["rust"] });
    const contents = 'fn a() {\n  let value = self.sum.checked_sub(&old).ok_or("underflow")?;\n}';
    state.file = {
      relativePath: "sum.rs",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const quote = {
      startLine: 2,
      endLine: 2,
      text: "self.sum.checked_sub(&old)",
      startColumn: 15,
      endColumn: 41,
    };
    const inner = { ...quote, text: "checked_sub(&old)", startColumn: 24 };
    await using screen = await render(
      <div data-stage-pane="1" data-stage-item="file:sum.rs" style={{ width: 900 }}>
        <style>{appCss}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 300, display: "flex", flexDirection: "column" }}
        >
          {filePreview("sum.rs", null, null, threadRef, false, {
            highlight: quote,
            highlights: [quote, inner],
          })}
        </div>
      </div>,
    );
    const tokenColors = () =>
      new Set(
        [
          ...(screen.container
            .querySelector("diffs-container")
            ?.shadowRoot?.querySelectorAll("[data-content] [data-line] span") ?? []),
        ].map((token) => getComputedStyle(token).color),
      );
    await vi.waitFor(() => {
      expect(quotedText()).toEqual([quote.text, inner.text]);
      expect(tokenColors().size).toBeGreaterThan(3);
    });
    const code = screen.container
      .querySelector("diffs-container")!
      .shadowRoot!.querySelector("pre")!;
    const markup = code.innerHTML;
    const [range] = CSS.highlights.get("t3-stage-quote")! as unknown as Iterable<Range>;
    const pane = screen.container.querySelector("[data-stage-pane]")!.getBoundingClientRect();
    const box = range!.getBoundingClientRect();
    using serialize = vi.spyOn(XMLSerializer.prototype, "serializeToString");
    const context = await panePixels();
    const { canvas } = context;
    expect(code.innerHTML).toBe(markup);
    expect(quotedText()).toEqual([quote.text, inner.text]);

    // A line of pixels over most letters. An image has no web fonts, so nothing is exactly in place.
    const y = Math.round(box.top - pane.top + 2);
    const { data } = context.getImageData(0, y, canvas.width, 1);
    const end = data.length - 4 * 8;
    const differs = (pixel: number) =>
      [0, 1, 2].reduce((sum, at) => sum + Math.abs(data[pixel + at]! - data[end + at]!), 0) > 40;
    let longest = 0;
    for (let pixel = 0, run = 0; pixel < end; pixel += 4) {
      run = differs(pixel) ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    // One stretch as long as the quote, where letters alone make runs of a few pixels.
    expect(longest).toBeGreaterThan(box.width * 0.8);
    expect(longest).toBeLessThan(box.width * 1.25);
    // Quotes that overlap are painted once, as on screen.
    const copy = serialize.mock.calls[0]![0] as Element;
    const painted = [...copy.querySelectorAll('span[style^="background-color"]')];
    expect(painted.map((part) => part.textContent).join("")).toBe(quote.text);
  });

  it("paints only the code an agent quotes, and fades the lines without a mark", async () => {
    using _settings = setup();
    const contents = "fn a() {\n  self.sum.checked_sub(&old);\n  if b {\n    c();\n  }\n}";
    state.file = {
      relativePath: "sum.rs",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const stage = (more: Partial<StageFileItem>) => (
      <div style={{ height: 360, display: "flex", flexDirection: "column" }}>
        {filePreview("sum.rs", null, null, threadRef, false, more)}
      </div>
    );
    const rows = () =>
      Object.fromEntries(
        [
          ...(document
            .querySelector("diffs-container")
            ?.shadowRoot?.querySelectorAll<HTMLElement>("[data-content] [data-line]") ?? []),
        ].map((row) => [
          row.dataset.line,
          `${row.getAttribute("data-file-link-reveal") ?? "-"} ${getComputedStyle(row).opacity}`,
        ]),
      );
    const quote = {
      startLine: 2,
      endLine: 2,
      text: "self.sum.checked_sub(&old)",
      startColumn: 3,
      endColumn: 29,
    };
    const block = {
      startLine: 3,
      endLine: 5,
      text: "if b {\n    c();\n  }",
      startColumn: 3,
      endColumn: 4,
    };
    await using screen = await render(
      stage({ highlight: quote, highlights: [quote, block], dimOthers: true }),
    );
    await vi.waitFor(() =>
      expect(rows()).toEqual({
        1: "- 0.75",
        2: "text 1",
        3: "text 1",
        4: "text 1",
        5: "text 1",
        6: "- 0.75",
      }),
    );
    expect(quotedText()).toEqual([quote.text, "if b {", "    c();", "  }"]);
    const text = document.querySelector("diffs-container")!.shadowRoot!.querySelector("pre")!;
    const markup = text.innerHTML;

    // Another highlight replaces it, and nothing was added to the rows for either.
    await screen.rerender(stage({ highlight: block }));
    await vi.waitFor(() => expect(quotedText()).toEqual(["if b {", "    c();", "  }"]));
    expect(rows()).toMatchObject({ 1: "- 1", 2: "- 1", 3: "text 1" });
    expect(text.querySelectorAll("*").length).toBe(
      new DOMParser().parseFromString(markup, "text/html").body.querySelectorAll("*").length,
    );

    // A line that no longer has the text is marked whole.
    await screen.rerender(stage({ highlight: { ...quote, startColumn: 1 } }));
    await vi.waitFor(() => expect(rows()).toMatchObject({ 2: " 1", 3: "- 1" }));
    expect(quotedText()).toEqual([]);

    await screen.rerender(stage({ highlight: quote }));
    await vi.waitFor(() => expect(quotedText()).toEqual([quote.text]));
    await screen.rerender(<div />);
    expect(quotedText()).toEqual([]);
  });

  it("keeps the top source line when the second of two Stage folds expands and the first is cleared", async () => {
    using _settings = setup();
    const relativePath = "/outside/compare.txt";
    const contents = Array.from({ length: 1100 }, (_, i) => `row ${i + 1}`).join("\n");
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
    const folds = [
      { startLine: 24, endLine: 405 },
      { startLine: 650, endLine: 850 },
    ];
    const preview = (foldedRanges: typeof folds) => (
      <div data-stage-pane="1" data-stage-item="file:compare.txt">
        <style>{appCss}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 500, display: "flex", flexDirection: "column" }}
        >
          {filePreview(relativePath, null, { line: 10, requestId: 1 }, threadRef, false, {
            highlight: { startLine: 10, endLine: 20 },
            foldedRanges,
          })}
        </div>
      </div>
    );
    await using screen = await render(preview(folds));
    const visible = () => measureStageViewport(screen.container, null)?.panes[0];
    await vi.waitFor(() => expect(visible()?.foldedRanges).toEqual(folds));
    const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
    await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
    // The reveal holds its line until the reader takes over.
    scroller.dispatchEvent(new WheelEvent("wheel"));
    scroller.scrollTop = 257 * 20;
    const second = screen.getByRole("button", { name: "Expand folded lines (201)" });
    await expect.element(second).toBeVisible();
    const top = visible()!.visibleLines!.startLine;
    expect(top).toBeGreaterThan(630);
    // The viewer takes no pointer while it scrolls, and a click then would scroll for another try.
    await vi.waitFor(() => {
      const { left, top: y } = second.element().getBoundingClientRect();
      const root = second.element().getRootNode() as ShadowRoot;
      expect(root.elementFromPoint(left + 5, y + 5)).toBe(second.element());
    });
    await second.click();
    await vi.waitFor(() => {
      expect(visible()?.foldedRanges).toEqual(folds.slice(0, 1));
      expect(visible()?.visibleLines?.startLine).toBe(top);
    });
    await screen.rerender(preview([]));
    await vi.waitFor(() => expect(visible()?.visibleLines?.startLine).toBe(top));
  });

  it("brings a line into view above what lies over the end of a file, and tells no line below", async () => {
    using _settings = setup();
    const relativePath = "/outside/covered.txt";
    const contents = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`).join("\n");
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
    await using screen = await render(
      <div data-stage-pane="1" data-stage-item={`file:${relativePath}`}>
        <style>{`${appCss} .file-preview-virtualizer { scroll-padding-bottom: 200px }`}</style>
        <div
          data-right-panel-kept-surface
          style={{ height: 500, display: "flex", flexDirection: "column" }}
        >
          {filePreview(relativePath, null, { line: 150, requestId: 1 }, threadRef, false, {
            reveal: { line: 150, alignment: "bottom", requestId: 1 },
          })}
        </div>
      </div>,
    );
    await expect.element(screen.getByText("row 150", { exact: true })).toBeVisible();
    await vi.waitFor(() => {
      expect(measureStageViewport(screen.container, null)?.panes[0]?.visibleLines?.endLine).toBe(
        150,
      );
      const scroller = screen.container.querySelector(".file-preview-virtualizer")!;
      const row = document
        .querySelector("diffs-container")!
        .shadowRoot!.querySelector('[data-line="150"]')!;
      // The reveal leaves a line where it is that is a pixel off.
      const end = scroller.getBoundingClientRect().bottom - 200;
      expect(Math.abs(row.getBoundingClientRect().bottom - end)).toBeLessThanOrEqual(1);
    });
  });

  it("marks every line of a Stage highlight and shows its label", async () => {
    using _settings = setup();
    const relativePath = "/outside/notes.txt";
    const contents = "one\ntwo\nthree\nfour\nfive";
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
    await using screen = await render(
      <div style={{ height: 360, display: "flex", flexDirection: "column" }}>
        {filePreview(relativePath, null, null, threadRef, false, {
          highlight: { startLine: 1, endLine: 2, label: "Read this block" },
          highlights: [
            { startLine: 1, endLine: 2 },
            { startLine: 4, endLine: 5 },
          ],
        })}
      </div>,
    );
    await expect.element(screen.getByText("Read this block")).toBeVisible();
    await vi.waitFor(() => {
      const root = document.querySelector("diffs-container")?.shadowRoot;
      expect(
        Array.from(root?.querySelectorAll("[data-line][data-file-link-reveal]") ?? []).map((row) =>
          row.getAttribute("data-line"),
        ),
      ).toEqual(["1", "2", "4", "5"]);
    });
  });

  it("shows a Stage highlight in the upper third, and scrolls elsewhere without moving it", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 900 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const stageFile = (requestId: number, reveal?: StageFileItem["reveal"]) => {
      state.file = {
        relativePath: "staged.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, display: "flex", flexDirection: "column" }}>
          {filePreview("staged.ts", null, { line: 300, requestId }, threadRef, false, {
            highlight: { startLine: 300, endLine: 340 },
            reveal,
          })}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer")!;
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const offset = (line: number) =>
      (row(line)?.getBoundingClientRect().top ?? Number.NaN) -
      scroller().getBoundingClientRect().top;

    await using screen = await render(stageFile(1));
    await vi.waitFor(() => {
      const share = offset(300) / scroller().clientHeight;
      expect(share).toBeGreaterThan(0.18);
      expect(share).toBeLessThan(0.26);
    });

    await screen.rerender(stageFile(2, { line: 700, alignment: "top", requestId: 9 }));
    await vi.waitFor(() => expect(Math.abs(offset(700))).toBeLessThan(2));
    expect(row(700)?.hasAttribute("data-file-link-reveal")).toBe(false);

    await screen.rerender(stageFile(3, { line: 340, alignment: "bottom", requestId: 10 }));
    await vi.waitFor(() => expect(Math.abs(offset(341) - scroller().clientHeight)).toBeLessThan(2));
    expect(row(340)?.hasAttribute("data-file-link-reveal")).toBe(true);
  });

  it.each([
    { viewer: "editable", relativePath: "src/staged.txt" },
    { viewer: "read-only", relativePath: "/outside/staged.txt" },
  ])(
    "keeps what the reader looks at in place in the $viewer viewer when the pane changes its width",
    async ({ relativePath }) => {
      using _settings = setup();
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
      const contents = Array.from(
        { length: 300 },
        (_, i) => `Line ${i + 1}. ${"words that wrap ".repeat(1 + ((i * 7) % 5) ** 2)}`,
      ).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      const pane = (width: number, height = 700) => (
        <div style={{ width, height, display: "flex", flexDirection: "column" }}>
          <style>{`${appCss} .file-preview-virtualizer { scroll-padding-bottom: 200px }`}</style>
          {filePreview(relativePath, null, { line: 150, requestId: 1 }, threadRef, false, {
            highlight: { startLine: 150, endLine: 152 },
            reveal: { line: 150, alignment: "center", requestId: 1 },
          })}
        </div>
      );
      await using screen = await render(pane(1000));
      const scroller = () =>
        screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      const row = (line: number) =>
        scroller()
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector(`[data-line="${line}"]`)
          ?.getBoundingClientRect();
      const top = (line: number) =>
        (row(line)?.top ?? Number.NaN) - scroller().getBoundingClientRect().top;
      const isAt = (line: number, offset: number) =>
        vi.waitFor(() => expect(Math.abs(top(line) - offset)).toBeLessThanOrEqual(1.5));
      await vi.waitFor(() => {
        expect(top(150)).toBeGreaterThan(100);
        expect(top(150)).toBeLessThan(400);
      });
      // The reveal holds its line until the reader takes over.
      await userEvent.click(scroller());
      const highlight = top(150);

      await screen.rerender(pane(300));
      await isAt(150, highlight);
      await screen.rerender(pane(1000));
      await isAt(150, highlight);

      // Lower and narrower, all of it still ends above what lies over the end of the file. The next
      // width comes with the scroll event of the last correction, before the viewer draws its rows.
      await screen.rerender(pane(300));
      await isAt(150, highlight);
      const resized = new Promise((resolve) =>
        scroller().addEventListener("scroll", () => resolve(screen.rerender(pane(300, 560))), {
          once: true,
        }),
      );
      await screen.rerender(pane(1000));
      await resized;
      await vi.waitFor(() =>
        expect(row(152)!.bottom).toBeLessThanOrEqual(
          scroller().getBoundingClientRect().bottom - 199,
        ),
      );
      expect(top(150)).toBeGreaterThanOrEqual(-1);
      await screen.rerender(pane(1000));
      await isAt(150, highlight);

      // Without a highlight in view, it is the first line that shows in full.
      scroller().scrollTop += 2000;
      const line = await vi.waitFor(() => {
        // The viewer has moved its window of mounted rows to the new offset.
        expect(row(150)).toBeUndefined();
        const found = Array.from({ length: 145 }, (_, i) => 153 + i).find((n) => top(n) >= 0);
        expect(found).toBeDefined();
        return found!;
      });
      const first = top(line);
      await screen.rerender(pane(300));
      await isAt(line, first);
      await screen.rerender(pane(1000));
      await isAt(line, first);
    },
  );

  it("starts a Stage pane that shares its row without the file tree, until the user opens it", async () => {
    using _settings = setup();
    const contents = "one";
    state.file = { relativePath: "staged.ts", contents, byteLength: 3, truncated: false };
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const pane = (compact: boolean, width: number, treeCollapsed = false) => (
      <div style={{ height: 360, width, display: "flex", flexDirection: "column" }}>
        {filePreview("staged.ts", null, null, threadRef, true, { compact, treeCollapsed })}
      </div>
    );
    await using screen = await render(pane(false, 900));
    const tree = screen.getByRole("complementary", { name: "File explorer" });
    await expect.element(tree).toBeInTheDocument();
    await screen.rerender(pane(false, 500));
    await expect.element(tree).not.toBeInTheDocument();
    await screen.rerender(pane(true, 900));
    await expect.element(tree).not.toBeInTheDocument();

    await screen.getByRole("button", { name: "Show file explorer" }).click();
    await expect.element(tree).toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide file explorer" }).click();
    await expect.element(tree).not.toBeInTheDocument();
    // Neither changed what a pane with room for the tree does.
    await screen.rerender(pane(false, 900));
    await expect.element(tree).toBeInTheDocument();

    // Opened beside an agent's file, it stays when the user picks another, whatever they prefer.
    await screen.getByRole("button", { name: "Hide file explorer" }).click();
    await screen.rerender(pane(false, 900, true));
    await screen.getByRole("button", { name: "Show file explorer" }).click();
    await screen.rerender(pane(false, 900));
    await expect.element(tree).toBeInTheDocument();
    await screen.getByRole("button", { name: "Hide file explorer" }).click();
    await expect.element(tree).not.toBeInTheDocument();
  });

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, reveal)}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    await using screen = await render(hostFile(null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
    scroller()!.scrollTop = 2500;
    // The viewer has moved its window of mounted rows to the new offset.
    await vi.waitFor(() => expect(row(1)).toBeNull());

    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);

    // Starting the worker pool unmounts the viewer and mounts a new one.
    state.diffWorkersReady = false;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()).toBeNull());
    state.diffWorkersReady = true;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      label,
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      using _settings = setup();
      localStorage.setItem("t3code.renderMarkdown", "false");
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
          {/* Each case gets its own thread so it does not resume the previous case's scroll. */}
          {filePreview("notes.md", null, null, { environmentId, threadId: ThreadId.make(label) })}
        </div>,
      );

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(
          shadowRoot()?.querySelector('[data-content][contenteditable="true"]'),
        ).not.toBeNull(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: x + (frame?.left ?? 0),
          y: y + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
      // Native drag autoscroll moves one step per frame, so a slow runner can take seconds to
      // cross a window. Scroll a few rows at a time instead, extending the drag after each step.
      const reachedTarget = () => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        return direction === "down"
          ? firstMounted >= targetFirstMounted
          : firstMounted <= targetFirstMounted;
      };
      for (let step = 0; step < 20 && !reachedTarget(); step++) {
        scroller.scrollTop += (direction === "down" ? 20 : -20) * startRect.height;
        await vi.waitFor(() => {
          const topLine = String(Math.floor(scroller.scrollTop / startRect.height) + 1);
          expect([...rows()].some((row) => row.getAttribute("data-line") === topLine)).toBe(true);
        });
        await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      }
      expect(reachedTarget()).toBe(true);
      await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
    },
  );
});

describe("rendered Markdown task saves", () => {
  it("renders the whole file of a truncated read, read-only", async () => {
    using _settings = setup();
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/tasks.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/tasks.md"
          ? Promise.resolve(
              new Response("- [ ] Keep the rest of this file\n\nPast the first megabyte\n"),
            )
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    // The virtualized list mounts its pieces after measuring the viewport.
    await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
        ifRevisions: [],
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("workspace image previews", () => {
  it("keeps an unchanged image loaded across commands and reloads it on refresh", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    state.assetUrl = {
      _tag: "Success",
      url: "/favicon-16x16.png",
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "revision-1",
    };
    const image = () => screen.container.querySelector("img[src^='/favicon-16x16.png']");
    await using screen = await render(filePreview("diagram.png", "mutation-1"));
    await vi.waitFor(() => expect(image()).not.toBeNull(), { timeout: 5_000 });
    const loaded = image();

    await screen.rerender(filePreview("diagram.png", "mutation-2"));
    expect(image(), "an unchanged image was remounted").toBe(loaded);

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));
    await vi.waitFor(() => expect(image()).not.toBe(loaded));
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("workspace browser preview refresh", () => {
  it.each([
    {
      label: "reloads a rendered HTML preview on refresh when fileRevision advances",
      relativePath: "page.html",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
  ])("$label", async ({ relativePath, workspaceMutationId, withFileRevision }) => {
    using _settings = setup();
    using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const isPdf = relativePath.endsWith(".pdf");
    const mediaType = isPdf ? "application/pdf" : "text/html";
    const v1Url = `data:${mediaType},v1`;
    const v2Url = `data:${mediaType},v2`;
    if (!isPdf) {
      state.file = {
        relativePath,
        contents: "<h1>v1</h1>",
        byteLength: 11,
        truncated: false,
      };
    }
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      const refreshed = revision !== workspaceMutationId;
      return {
        _tag: "Success",
        url: refreshed ? v2Url : v1Url,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };

    await using screen = await render(filePreview(relativePath, workspaceMutationId));
    const shownIframeSrc = () =>
      screen.container.querySelector('iframe:not([aria-hidden="true"])')?.getAttribute("src");
    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v1Url)).toBe(true));

    await userEvent.click(screen.getByRole("button", { name: "Refresh workspace files" }));

    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v2Url)).toBe(true));
    expect(seenRevisions.at(-1)).not.toBe(workspaceMutationId);
    if (isPdf) expect(state.fileRefresh).not.toHaveBeenCalled();
    else expect(state.fileRefresh).toHaveBeenCalledOnce();
  });
});

describe("rendered Markdown select all", () => {
  it("copies the whole chunked file with its own line endings", async () => {
    using _settings = setup();
    const contents = `first\r\r# ${"x\r\r# ".repeat(2_000)}end`;
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "cr.md")}
      </div>,
    );
    const firstChunk = await vi.waitFor(() => {
      const first = document.querySelector("h1");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(firstChunk);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("copies only a word selected inside the preview", async () => {
    using _settings = setup();
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, "---\ntitle: Internal draft\n---\n\nHello\n", "draft.md")}
      </div>,
    );
    await userEvent.dblClick(screen.getByText("Hello"));
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied?.trim()).toBe("Hello");
  });

  it("copies every section when the native Select All command runs", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 500 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // The context menu's and Edit menu's Select All run this command, not a key event.
    document.execCommand("selectAll");
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      // Unhandled, the browser copies the selection as the page renders it.
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toContain("Section 0");
    expect(copied).toContain("Section 250");
    expect(copied).toContain("Section 499");
  });

  it("keeps a selection's start while it is dragged across offscreen sections", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 2000 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "dragged.md")}
      </div>,
    );
    const paragraphText = (index: number) =>
      [...document.querySelectorAll("p")].find(
        (paragraph) => paragraph.textContent === `Paragraph ${index}.`,
      )?.firstChild ?? null;
    const start = await vi.waitFor(() => {
      const text = paragraphText(1);
      expect(text).not.toBeNull();
      return text!;
    });
    await userEvent.click(start.parentElement!);
    const selection = document.getSelection()!;
    const selectionChange = () =>
      new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
    let changed = selectionChange();
    selection.setBaseAndExtent(start, 5, start, 6);
    await changed;
    const scroller = document.querySelector<HTMLElement>("[data-file-content-focus]")!;
    // A drag that scrolls the list moves the selection's end onto each newly shown row.
    let focus: Node = start;
    let end = paragraphText(1000);
    while (!end) {
      scroller.scrollTop += 3000;
      await vi.waitFor(() => {
        const bottom = scroller.getBoundingClientRect().bottom;
        const shown = [...document.querySelectorAll("p")].findLast(
          (paragraph) =>
            paragraph.textContent?.startsWith("Paragraph") &&
            paragraph.getBoundingClientRect().top < bottom,
        )?.firstChild;
        expect(shown && shown !== focus).toBe(true);
        focus = shown!;
      });
      changed = selectionChange();
      selection.extend(focus, 4);
      await changed;
      end = paragraphText(1000);
    }
    selection.extend(end, 4);
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toMatch(/^raph 1\./);
    expect(copied).toContain("Section 600");
    expect(copied).toMatch(/Section 1000\n+Para$/);
  });
});

describe("rendered Markdown keyboard scrolling", () => {
  const longMarkdown = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
  ).join("\n");
  const withAppCss = () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    return { [Symbol.dispose]: () => style.remove() };
  };
  const scroller = () => {
    const list = document.querySelector<HTMLElement>(".scrollbar-gutter-both");
    expect(list).not.toBeNull();
    return list!;
  };

  it("scrolls with PageDown after clicking the rendered text", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    await userEvent.click(heading);
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });

  it("pages with Space and Shift+Space instead of typing into the composer", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const typed: string[] = [];
    const redirect = (event: KeyboardEvent) => {
      if (!shouldTypeToFocusComposer(event)) return;
      event.preventDefault();
      typed.push(event.key);
    };
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    window.addEventListener("keydown", redirect, true);
    using _redirect = {
      [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
    };
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
    const scrollEnd = () =>
      new Promise((resolve) => scroller().addEventListener("scrollend", resolve, { once: true }));
    const settled = scrollEnd();
    await userEvent.keyboard(" ");
    await settled;
    expect(typed).toEqual([]);
    const paged = scroller().scrollTop;
    expect(paged).toBeGreaterThan(0);
    await userEvent.keyboard("{Shift>} {/Shift}");
    // The smooth scroll back can end a few pixels short of the top under load.
    await vi.waitFor(() => expect(scroller().scrollTop).toBeLessThan(paged));
    expect(typed).toEqual([]);
  });

  it.each([
    ["focus moves into the panel", undefined],
    ["a tree row opens the file", "[data-file-content-focus]"],
  ])("scrolls with PageDown once %s", async (_case, selector) => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        style={{ height: 600, display: "flex", flexDirection: "column" }}
      >
        <div data-right-panel-surface-content style={{ display: "contents" }}>
          {markdownPreview(false, longMarkdown, "long.md")}
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("h2")).not.toBeNull();
      expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    });
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    if (selector) focus.request({ area: "panel", selector });
    else focus.focus("panel");
    await vi.waitFor(() => expect(document.activeElement).toBe(scroller()));
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });
});

describe("rendered Markdown fragment links", () => {
  it("scrolls to a heading in a piece the list has not mounted yet", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const sections = Array.from(
      { length: 40 },
      (_, index) => `## Part ${index}\n\n${"Words. ".repeat(80)}`,
    );
    const contents = `[Jump](#bottom-section)\n\n## Setup\n\n${sections.join("\n\n")}\n\n## Bottom Section\n\n<a id="setup">Explicit</a> [Back](#setup-1)\n`;
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "long.md")}
      </div>,
    );
    const link = screen.getByRole("link", { name: "Jump" });
    await expect.element(link).toBeVisible();
    expect(document.getElementById("user-content-bottom-section")).toBeNull();
    await userEvent.click(link);
    await expect.element(screen.getByRole("heading", { name: "Bottom Section" })).toBeInViewport();
    // The later explicit id="setup" takes the slug, so the earlier heading is setup-1.
    await userEvent.click(screen.getByRole("link", { name: "Back" }));
    await expect.element(screen.getByRole("heading", { name: "Setup" })).toBeInViewport();
  });
});
describe("rendered Markdown relative images", () => {
  it.each([["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"]])(
    "resolves relative images in %s against its folder",
    async (relativePath, expectedPath) => {
      using _settings = setup();
      await using _screen = await render(
        markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
      );
      await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
      expect(state.assetResources).toContainEqual(
        expect.objectContaining({ _tag: "media-file", path: expectedPath }),
      );
    },
  );
});

describe("source file highlight quoting", () => {
  it("quotes a multi-line highlighted selection into the composer and opens comment form from the floating toolbar", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const quoteThread = {
      environmentId,
      threadId: ThreadId.make("quote-highlight-thread"),
    };
    const contents = [
      "const alpha = 1;",
      "const beta = 2;",
      "const gamma = 3;",
      "const delta = 4;",
    ].join("\n");
    state.file = {
      relativePath: "src/sample.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/sample.ts", null, null, quoteThread)}
      </div>,
    );

    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    const firstLine = root.querySelector<HTMLElement>('[data-line="1"]')!;
    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });

    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowDown}{ArrowRight}{/Shift}");
    const quoteButton = await vi.waitFor(() => {
      const toolbar = document.querySelector("[data-file-selection-toolbar]");
      expect(toolbar).not.toBeNull();
      const button = toolbar!.querySelector<HTMLButtonElement>(
        'button[aria-label="Quote selection in composer"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });

    await userEvent.click(quoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({
        filePath: "src/sample.ts",
        sectionId: "file:src/sample.ts",
        sectionTitle: "File excerpt",
        rangeLabel: "L1 to L3",
        text: "",
        fenceLanguage: "ts",
        diff: "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;",
      });
    });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    // Highlight again and click Comment -> inline form exposes zero-note Quote action.
    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });
    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    const commentButton = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '[data-file-selection-toolbar] button[aria-label="Comment on selection"]',
      );
      expect(button).not.toBeNull();
      return button!;
    });
    await userEvent.click(commentButton);
    const inlineQuoteButton = await vi.waitFor(() => {
      const annotation = screen.container.querySelector("[data-diff-comment-annotation]");
      expect(annotation).not.toBeNull();
      const button = Array.from(annotation!.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "Quote",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await userEvent.click(inlineQuoteButton);
    await vi.waitFor(() => {
      const comments =
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments ?? [];
      expect(comments).toHaveLength(2);
      expect(comments[1]).toMatchObject({
        rangeLabel: "L1 to L2",
        sectionTitle: "File excerpt",
        text: "",
      });
      expect(screen.container.querySelector("[data-diff-comment-annotation]")).toBeNull();
    });
  });

  it("shows a submitted comment inline again after the file view remounts", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const commentThread = { environmentId, threadId: ThreadId.make("comment-remount-thread") };
    const contents = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    state.file = {
      relativePath: "src/remount.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    useComposerDraftStore.getState().addReviewComment(
      commentThread,
      buildFileReviewComment({
        id: "remounted-comment",
        filePath: "src/remount.ts",
        startLine: 1,
        endLine: 2,
        text: "Rename these",
        contents,
      }),
    );

    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/remount.ts", null, null, commentThread)}
      </div>,
    );

    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="2"]'),
      ).toBeTruthy(),
    );
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector("[data-diff-comment-annotation]")?.textContent ?? "",
      ).toContain("Rename these"),
    );
  });

  it.each([
    "before the file view opens",
    "after it opened on cached contents",
    "after the comment was submitted in this view",
  ])("keeps the code a comment quotes when the file changed %s", async (when) => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const thread = { environmentId, threadId: ThreadId.make(`stale-comment ${when}`) };
    const original = "const one = 1;\nconst two = 2;\nconst three = 3;\n";
    const show = (contents: string) => {
      state.file = {
        relativePath: "src/stale.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
          {filePreview("src/stale.ts", null, null, thread)}
        </div>
      );
    };
    const submittedHere = when === "after the comment was submitted in this view";
    if (!submittedHere) {
      useComposerDraftStore.getState().addReviewComment(
        thread,
        buildFileReviewComment({
          id: "stale-comment",
          filePath: "src/stale.ts",
          startLine: 2,
          endLine: 2,
          text: "Rename this",
          contents: original,
        }),
      );
    }
    const changed = `// new a\n// new b\n${original}`;
    let quoted = "const two = 2;";
    const openedOnOriginal = when.startsWith("after");

    await using screen = await render(show(openedOnOriginal ? original : changed));
    const annotation = () => screen.container.querySelector("[data-diff-comment-annotation]");
    const reviewComment = () =>
      useComposerDraftStore.getState().getComposerDraft(thread)?.reviewComments[0];
    const typeOnLine = async (line: number, key: string, loaded: string) => {
      const editor = await vi.waitFor(() => {
        const content = screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector<HTMLElement>('[data-content][contenteditable="true"]');
        expect(content?.textContent).toContain(loaded);
        return content!;
      });
      await userEvent.click(editor.querySelector<HTMLElement>(`[data-line="${line}"]`)!);
      await userEvent.keyboard(key);
      await vi.waitFor(() => expect(state.optimistic?.contents).toContain(key));
    };
    if (submittedHere) {
      const lineTwo = await vi.waitFor(() => {
        const cell = screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector<HTMLElement>('[data-column-number="2"]');
        expect(cell).toBeTruthy();
        return cell!;
      });
      await userEvent.click(lineTwo);
      await screen.getByRole("textbox", { name: "Comment on lines L2" }).fill("Rename this");
      await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));

      // The composer is empty from sending until the send fails; the file changes meanwhile.
      const sent = await vi.waitFor(() => {
        expect(reviewComment()).toBeDefined();
        return reviewComment()!;
      });
      useComposerDraftStore.getState().removeReviewComment(thread, sent.id);
      await screen.rerender(show(original.replace("one", "uno")));
      await typeOnLine(2, "Q", "uno");
      useComposerDraftStore.getState().addReviewComment(thread, sent);
      await typeOnLine(3, "Z", "uno");
      quoted = state.optimistic!.contents.split("\n")[1]!;
      expect(quoted).toContain("Q");
      expect(reviewComment()?.diff).toBe(quoted);
      state.optimistic = null;
    }
    if (openedOnOriginal) {
      await vi.waitFor(() => expect(annotation()?.textContent).toContain("Rename this"));
      await screen.rerender(show(changed));
    }
    await typeOnLine(1, "x", "// new b");

    expect(reviewComment()?.diff).toBe(quoted);
    expect(reviewComment()?.startIndex).toBe(1);
    expect(annotation()).toBeNull();
  });

  it("keeps the Stage line selection when the user clicks into the composer", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const relativePath = "src/stage-selection.ts";
    const contents = "const one = 1;\nconst two = 2;\n";
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
    using selectStageLines = vi.spyOn(stageState, "selectStageLines").mockImplementation(() => {});
    await using screen = await render(
      <div className="flex h-[500px] w-[800px] flex-col">
        {filePreview(relativePath, null, null, threadRef, true)}
        <textarea aria-label="Message composer" />
      </div>,
    );
    const firstLine = await vi.waitFor(() => {
      const line = screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>('[data-line="1"]');
      expect(line).toBeInstanceOf(HTMLElement);
      return line!;
    });
    await userEvent.click(firstLine);
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    await vi.waitFor(() =>
      expect(selectStageLines).toHaveBeenLastCalledWith(threadRef, relativePath, {
        startLine: 1,
        endLine: 2,
      }),
    );

    const composer = screen.getByRole("textbox", { name: "Message composer" });
    await composer.click();
    await expect.element(composer).toHaveFocus();
    expect(selectStageLines).toHaveBeenLastCalledWith(threadRef, relativePath, {
      startLine: 1,
      endLine: 2,
    });
  });

  it("dismisses the floating toolbar on Escape and when the file reloads from disk", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const dismissThread = {
      environmentId,
      threadId: ThreadId.make("quote-dismiss-thread"),
    };
    const renderFile = (contents: string) => {
      state.file = {
        relativePath: "src/dismiss.ts",
        contents,
        byteLength: contents.length,
        truncated: false,
      };
      return (
        <div className="flex h-[500px] w-[800px] flex-col">
          {filePreview("src/dismiss.ts", null, null, dismissThread)}
        </div>
      );
    };

    await using screen = await render(renderFile("const one = 1;\nconst two = 2;\n"));
    const root = await vi.waitFor(() => {
      const shadowRoot = screen.container.querySelector("diffs-container")?.shadowRoot;
      expect(shadowRoot?.querySelector("[data-content]")).not.toBeNull();
      return shadowRoot!;
    });
    const firstLine = root.querySelector<HTMLElement>('[data-line="1"]')!;
    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });

    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );

    await userEvent.click(firstLine);
    await vi.waitFor(() => {
      expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
      expect(root.querySelector("[data-caret]")).not.toBeNull();
    });
    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowRight}{/Shift}");
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).not.toBeNull(),
    );

    await screen.rerender(renderFile("const one = 10;\nconst two = 20;\n"));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-file-selection-toolbar]")).toBeNull(),
    );
  });
});

it("saves every file selected in the explorer and carries on past one that fails", async () => {
  using _settings = setup();
  localStorage.setItem("t3code.fileExplorerOpen", "true");
  state.file = { relativePath: "a.txt", contents: "a\n", byteLength: 2, truncated: false };
  await using screen = await render(filePreview("a.txt", null, null));
  const realFetch = globalThis.fetch;
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith("http://environment.test/api/assets/")) return realFetch(input, init);
    return url.endsWith("/a.txt") ? new Response(null, { status: 404 }) : new Response("x");
  });
  const saved: string[] = [];
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.download);
  });

  await expect.element(screen.getByRole("button", { name: "Save file" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Select three files" }));
  const save = screen.getByRole("button", { name: "Save 3 files" });
  await userEvent.dblClick(save);
  await vi.waitFor(() => expect(saved).toContain("c.txt"));
  await expect.element(save).not.toHaveAttribute("aria-disabled");
  // The second click lands while the first batch is still saving.
  expect(saved).toEqual(["b.txt", "c.txt"]);
});
