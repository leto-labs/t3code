import { useIsFocused } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import {
  expandStageFold,
  focusedStagePane,
  focusStageItem,
  loadedStageFile,
  onlySizesStage,
  zoomStage,
} from "@t3tools/client-runtime/stage";
import { createStageEnvironment } from "@t3tools/client-runtime/state/stage";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { stageScale, type StageItem, type StageSnapshot } from "@t3tools/contracts/stage";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Sheet } from "../../components/ui/Sheet";
import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAssetUrlState } from "../../state/assets";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { snippetFileName } from "@t3tools/client-runtime/highlighting-extensions";
import { SourceFileSurface } from "../files/SourceFileSurface";
import { nativeSourceRowId } from "../files/nativeSourceFileAdapter";
import { prepareSourceFileDocument } from "../files/source-file-document";
import {
  isStreamingCall,
  liveVoiceBlocksDictation,
  reportMobileLiveVoiceStagePaint,
  reportMobileLiveVoiceThreadShown,
  useLiveVoiceRepliesMuted,
  useMobileLiveVoice,
  useMobileLiveVoiceCaptions,
} from "../live-voice/liveVoice";
import { StageReview } from "../review/ReviewSheet";
import { HtmlRenderWebView } from "./HtmlRenderWebView";
import { StageDiagram } from "./StageDiagram";

export const environment = createStageEnvironment(connectionAtomRuntime, appAtomRegistry);

function StageFile({
  threadRef,
  cwd,
  item,
  onExpandFold,
}: {
  readonly onExpandFold: (line: number) => void;
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | null;
  readonly item: Extract<StageItem, { kind: "file" }>;
}) {
  const gt = useGT();
  const file = useEnvironmentQuery(
    item.snippet || cwd === null
      ? null
      : projectEnvironment.readFile({
          environmentId: threadRef.environmentId,
          input: { cwd, relativePath: item.path },
        }),
  );
  const { highlight, reveal } = item;
  const start = `${item.path}:${reveal?.line ?? highlight?.startLine ?? 0}:${reveal?.requestId ?? 0}`;
  const [shown, setShown] = useState({ path: item.path, start });
  // A file whose highlight goes away has nowhere else to start, and stays where the user reads it.
  if (start !== shown.start && (reveal || highlight || shown.path !== item.path))
    setShown({ path: item.path, start });
  const data = item.snippet ? { contents: item.snippet.source, truncated: false } : file.data;
  if (!data)
    return <StageNotice label={file.isPending ? gt`Loading file…` : gt`File unavailable`} />;
  const { marks, line, missing } = loadedStageFile(item, {
    lines: prepareSourceFileDocument(data.contents).lines,
    truncated: data.truncated,
  });
  const selectedRowIds = marks.flatMap(({ startLine, endLine }) =>
    Array.from({ length: endLine - startLine + 1 }, (_, index) =>
      nativeSourceRowId(startLine + index - 1),
    ),
  );
  return (
    <View className="flex-1">
      {highlight?.label ? (
        <Text
          numberOfLines={1}
          className="border-b border-border bg-primary/10 px-4 py-2 text-sm text-foreground"
        >
          {highlight.label}
        </Text>
      ) : null}
      {missing ? (
        <Text className="border-b border-border px-4 py-2 text-sm text-foreground-muted">
          {gt`This file is too large to load whole, and highlighted lines are past the part shown.`}
        </Text>
      ) : null}
      <SourceFileSurface
        key={shown.start}
        foldedRanges={item.foldedRanges}
        onExpandFold={onExpandFold}
        path={item.snippet ? snippetFileName(item.snippet.language) : item.path}
        contents={data.contents}
        initialLine={line}
        selectedRowIds={selectedRowIds}
        marks={marks}
        dimOthers={item.dimOthers}
        embedded
      />
    </View>
  );
}

function StageHtml({
  threadRef,
  item,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly item: Extract<StageItem, { kind: "html" }>;
}) {
  const gt = useGT();
  const title = item.title ?? gt`HTML page`;
  const asset = useAssetUrlState(threadRef.environmentId, {
    _tag: "attachment",
    attachmentId: item.artifactId,
    fileName: htmlRenderFileName(title),
    mimeType: "text/html",
    disposition: "inline",
  });
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  return uri && !failed ? (
    <HtmlRenderWebView uri={uri} title={title} nested={false} onLoadError={() => setFailed(true)} />
  ) : (
    <StageNotice
      label={
        failed || asset._tag === "Failure" ? gt`HTML page unavailable` : gt`Loading HTML page…`
      }
    />
  );
}

function StageNotice({ label }: { readonly label: string }) {
  return (
    <View className="flex-1 items-center justify-center px-4">
      <Text className="text-sm text-foreground-muted">{label}</Text>
    </View>
  );
}

/**
 * The last two lines of what is being said, which the Stage would hide with the thread. A muted reply
 * gets four, as on the web in a narrow window.
 */
function StageCaptions({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const view = useMobileLiveVoice()?.view;
  const isMuted = useLiveVoiceRepliesMuted() && view !== undefined && isStreamingCall(view);
  const captions = useMobileLiveVoiceCaptions(threadRef);
  const { bottom } = useSafeAreaInsets();
  const [userLines, setUserLines] = useState(1);
  const [replyLines, setReplyLines] = useState(1);
  if (captions === null || (captions.user === "" && captions.reply === "")) return null;
  return (
    <View
      pointerEvents="none"
      className="absolute inset-x-3 rounded-xl border border-border bg-sheet px-3 py-1.5"
      style={{ bottom: bottom + 12 }}
    >
      <View className={cn("justify-end overflow-hidden", isMuted ? "max-h-24" : "max-h-12")}>
        {/* Above a reply, the user's words stay only where both fit whole. */}
        {captions.user === "" ||
        (captions.reply !== "" && userLines + replyLines > (isMuted ? 4 : 2)) ? null : (
          <Text
            className="shrink-0 text-base leading-6 text-foreground-muted"
            onTextLayout={({ nativeEvent }) => setUserLines(nativeEvent.lines.length)}
          >
            {captions.user}
          </Text>
        )}
        {captions.reply === "" ? null : (
          <Text
            className="shrink-0 text-base leading-6 text-foreground"
            onTextLayout={({ nativeEvent }) => setReplyLines(nativeEvent.lines.length)}
          >
            {captions.reply}
          </Text>
        )}
      </View>
    </View>
  );
}

export function ThreadStage({
  threadRef,
  cwd,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | null;
}) {
  const gt = useGT();
  const canEdit = useAtomValue(environment.permissionAtom(threadRef.environmentId));
  const focusedThread = useIsFocused();
  const { environmentId, threadId } = threadRef;
  const channel = useRef<ReturnType<typeof environment.acquire> | null>(null);
  const reported = useRef({ isOpen: false, onCall: false });
  const [view, setView] = useState<{ snapshot: StageSnapshot; open: boolean } | null>(null);
  const [localItem, setLocalItem] = useState<string | null>(null);
  // A connection that may not change the Stage keeps a zoom of its own.
  const [localScale, setLocalScale] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the active thread's Stage subscription
  useEffect(() => {
    if (!focusedThread) return;
    const current = environment.acquire({ environmentId, threadId });
    channel.current = current;
    let first = true;
    const sync = () => {
      const snapshot = current.getSnapshot();
      if (!snapshot) {
        setView(null);
        return;
      }
      const initial = first;
      first = false;
      setView((previous) => ({
        snapshot,
        open:
          initial || !previous || snapshot.panes.length === 0
            ? false
            : // Lines selected or panes resized or zoomed on a desktop are nothing new to look at here.
              onlySizesStage(previous.snapshot, snapshot)
              ? previous.open
              : snapshot.layout === "chat"
                ? previous.snapshot.layout === "chat" && previous.open
                : true,
      }));
    };
    const unsubscribe = current.subscribe(sync);
    sync();
    const unfollow = current.viewport.follow(() =>
      appAtomRegistry.get(environment.permissionAtom(environmentId))
        ? // Code keeps the size from this app's own settings.
          {
            window: { sheet: reported.current.isOpen ? "open" : "closed", scalesCode: false },
            onCall: reported.current.onCall,
          }
        : null,
    );
    return () => {
      channel.current = null;
      unfollow();
      unsubscribe();
      current.release();
    };
  }, [environmentId, focusedThread, threadId]);
  const isOpen = view?.open === true;
  const call = useMobileLiveVoice()?.target;
  const onCall = call?.environmentId === environmentId && call.threadId === threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server whether this phone's sheet covers the chat, and whether the user is on it
  useEffect(() => {
    reported.current = { isOpen, onCall };
    channel.current?.viewport.changed();
  }, [isOpen, onCall]);
  const stageRevision = view?.snapshot.threadId === threadId ? view.snapshot.revision : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure the frame after this Stage layout has been committed
  useEffect(() => {
    if (!focusedThread || stageRevision === undefined || !liveVoiceBlocksDictation()) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (AppState.currentState === "active")
          reportMobileLiveVoiceStagePaint({ environmentId, threadId }, stageRevision);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [environmentId, focusedThread, stageRevision, threadId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure the frame that first shows the thread a call has moved to
  useEffect(() => {
    if (!focusedThread || !liveVoiceBlocksDictation()) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (AppState.currentState === "active")
          reportMobileLiveVoiceThreadShown({ environmentId, threadId });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [environmentId, focusedThread, threadId]);
  if (!focusedThread || !view || view.snapshot.panes.length === 0) return null;
  const { snapshot, open } = view;
  const items = snapshot.panes.flatMap((pane) => pane.items);
  const focused = focusedStagePane(snapshot)?.activeItemId;
  const item =
    items.find(({ id }) => id === (!canEdit && localItem ? localItem : focused)) ?? items[0];
  const setOpen = (next: boolean) => {
    setView((previous) => (previous ? { ...previous, open: next } : previous));
  };
  if (!item) return null;
  const pane = snapshot.panes.find((entry) => entry.items.includes(item))!;
  const isAlone = pane.scale !== undefined;
  const zoom = (change: ReturnType<typeof zoomStage>) => channel.current?.update(change);
  const name = (entry: StageItem) =>
    entry.kind === "diff"
      ? (entry.path ?? gt`Diff`)
      : entry.kind === "html"
        ? (entry.title ?? gt`HTML page`)
        : entry.kind === "diagram"
          ? (entry.title ?? gt`Diagram`)
          : (entry.title ?? entry.path);

  return (
    <>
      {!open ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open Stage`}
          onPress={() => setOpen(true)}
          className="mr-3 min-h-9 justify-center self-end rounded-full border border-border bg-sheet px-3"
        >
          <Text className="text-xs font-t3-semibold text-foreground">{gt`Stage`}</Text>
        </Pressable>
      ) : (
        <Sheet
          title={gt`Stage`}
          fullHeight
          onClose={() => setOpen(false)}
          onCloseRequest={() => setOpen(false)}
        >
          <View className="min-h-0 flex-1">
            <View className="shrink-0 border-b border-border">
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerClassName="gap-1 px-3 py-1.5"
              >
                {items.map((entry) => (
                  <Pressable
                    key={entry.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: entry.id === item.id }}
                    className={cn(
                      "min-h-9 max-w-48 justify-center rounded-full px-3",
                      entry.id === item.id && "bg-primary/10",
                    )}
                    onPress={() => {
                      if (canEdit) channel.current?.update(focusStageItem(snapshot, entry.id));
                      else setLocalItem(entry.id);
                    }}
                  >
                    <Text numberOfLines={1} className="text-xs font-t3-semibold text-foreground">
                      {name(entry)}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
            {item.kind === "file" ? (
              <StageFile
                key={item.id}
                threadRef={threadRef}
                cwd={cwd}
                item={item}
                onExpandFold={(line) => {
                  if (canEdit) channel.current?.update(expandStageFold(snapshot, item.path, line));
                }}
              />
            ) : item.kind === "html" ? (
              <StageHtml key={item.id} threadRef={threadRef} item={item} />
            ) : item.kind === "diagram" ? (
              <StageDiagram
                key={item.id}
                item={item}
                scale={(!canEdit && localScale) || stageScale(snapshot, pane)}
                onScale={(scale) => {
                  if (!canEdit) setLocalScale(scale);
                  else if (isAlone) zoom(zoomStage(snapshot, scale, pane.paneIndex));
                  else zoom(zoomStage(snapshot, scale));
                }}
                isAlone={isAlone}
                onAlone={
                  canEdit && (isAlone || snapshot.panes.length > 1)
                    ? (alone) =>
                        zoom(
                          zoomStage(
                            snapshot,
                            alone ? stageScale(snapshot) : undefined,
                            pane.paneIndex,
                          ),
                        )
                    : undefined
                }
              />
            ) : (
              <StageReview key={item.id} threadRef={threadRef} item={item} />
            )}
            <StageCaptions threadRef={threadRef} />
          </View>
        </Sheet>
      )}
    </>
  );
}
