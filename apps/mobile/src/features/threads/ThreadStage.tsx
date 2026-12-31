import { useIsFocused } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import {
  expandStageFold,
  focusedStagePane,
  focusStageItem,
  loadedStageFile,
  opensStage,
  zoomStagePane,
} from "@t3tools/client-runtime/stage";
import { createStageEnvironment } from "@t3tools/client-runtime/state/stage";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { stageScale, type StageItem, type StageSnapshot } from "@t3tools/contracts/stage";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { part, plural, useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { connectionAtomRuntime } from "../../connection/runtime";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useAssetUrlState } from "../../state/assets";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { snippetFileName } from "@t3tools/client-runtime/highlighting-extensions";
import { SourceFileSurface } from "../files/SourceFileSurface";
import { nativeSourceRowId } from "../files/nativeSourceFileAdapter";
import { prepareSourceFileDocument } from "../files/source-file-document";
import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";
import { LiveVoiceCaptions } from "../live-voice/LiveVoiceCaptions";
import {
  liveVoiceBlocksDictation,
  reportMobileLiveVoiceStagePaint,
  reportMobileLiveVoiceThreadShown,
  takeMobileLiveVoiceArrival,
  useLiveVoiceCaptionsSize,
  useMobileLiveVoice,
} from "../live-voice/liveVoice";
import { StageReview } from "../review/ReviewSheet";
import { HtmlRenderWebView } from "./HtmlRenderWebView";
import { forgetStage, isStageOpen, setStageOpen, showStage, useIsStageOpen } from "./shownStage";
import { StageDiagram } from "./StageDiagram";
import { StageFrame } from "./StageFrame";
import { StageItemName, StageTabs } from "./StageTabs";

export const environment = createStageEnvironment(connectionAtomRuntime, appAtomRegistry);

function StageFile({
  threadRef,
  cwd,
  item,
  coveredBottom,
  onExpandFold,
}: {
  readonly coveredBottom: number;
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
        coveredBottom={coveredBottom}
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

export function ThreadStage({
  threadRef,
  cwd,
  projectTitle,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string | null;
  readonly projectTitle: string | null;
}) {
  const gt = useGT();
  const canEdit = useAtomValue(environment.permissionAtom(threadRef.environmentId));
  const focusedThread = useIsFocused();
  const { environmentId, threadId } = threadRef;
  const threadKey = scopedThreadKey(environmentId, threadId);
  const channel = useRef<ReturnType<typeof environment.acquire> | null>(null);
  const reported = useRef({ isOpen: false, onCall: false });
  const isOpen = useIsStageOpen(threadKey);
  const [snapshot, setSnapshot] = useState<StageSnapshot | null>(null);
  const [localItem, setLocalItem] = useState<string | null>(null);
  const captionsSize = useLiveVoiceCaptionsSize();
  // A connection that may not change the Stage keeps a zoom of its own.
  const [localScale, setLocalScale] = useState<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the active thread's Stage subscription
  useEffect(() => {
    if (!focusedThread) return;
    const current = environment.acquire({ environmentId, threadId });
    channel.current = current;
    let previous: StageSnapshot | null = null;
    const sync = () => {
      const next = current.getSnapshot();
      const last = previous;
      previous = next;
      setSnapshot((shown) => (next === null && last === null ? shown : next));
      if (next === null) return;
      const isCallArriving =
        last === null && takeMobileLiveVoiceArrival({ environmentId, threadId });
      if (next.panes.length === 0) {
        forgetStage(threadKey);
        return;
      }
      const wasOpen = isStageOpen(threadKey);
      showStage(threadKey, opensStage(last, next, { wasOpen, isCallArriving }));
    };
    const unsubscribe = current.subscribe(sync);
    sync();
    const unfollow = current.viewport.follow(() =>
      appAtomRegistry.get(environment.permissionAtom(environmentId))
        ? // Code keeps the size from this app's own settings.
          {
            // One item at a time, beside the chat too, and nothing of how a desktop arranges them.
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
  }, [environmentId, focusedThread, threadId, threadKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a thread that is left opens on its messages the next time
  useEffect(() => () => forgetStage(threadKey), [threadKey]);
  const call = useMobileLiveVoice()?.target;
  const onCall = call?.environmentId === environmentId && call.threadId === threadId;
  /** The highest so far, so that the end of an item stays where it is as words come and go. */
  const [captionsHeight, setCaptionsHeight] = useState(0);
  const coveredBottom = onCall && captionsSize !== "off" ? captionsHeight : 0;
  const isColumn = useWorkspacePaneState().fileInspector.supported;
  const isCompact = onCall && !isColumn;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the server whether the Stage is in view here, and whether the user is on the call
  useEffect(() => {
    reported.current = { isOpen, onCall };
    channel.current?.viewport.changed();
  }, [isOpen, onCall]);
  const stageRevision = snapshot?.threadId === threadId ? snapshot.revision : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure the frame after this Stage layout has been committed
  useEffect(() => {
    if (!focusedThread || !isOpen || stageRevision === undefined || !liveVoiceBlocksDictation())
      return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (AppState.currentState === "active")
          reportMobileLiveVoiceStagePaint({ environmentId, threadId }, stageRevision);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [environmentId, focusedThread, isOpen, stageRevision, threadId]);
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
  if (snapshot === null || snapshot.panes.length === 0) return null;
  const items = snapshot.panes.flatMap((pane) => pane.items);
  const focused = focusedStagePane(snapshot)?.activeItemId;
  const item =
    items.find(({ id }) => id === (!canEdit && localItem ? localItem : focused)) ?? items[0];
  if (!item) return null;
  const pane = snapshot.panes.find((entry) => entry.items.includes(item))!;
  const name = (entry: StageItem) =>
    entry.kind === "diff"
      ? (entry.path ?? gt`Diff`)
      : entry.kind === "html"
        ? (entry.title ?? gt`HTML page`)
        : entry.kind === "diagram"
          ? (entry.title ?? gt`Diagram`)
          : (entry.title ?? entry.path);

  const hasTabs = items.length > 1;
  const tabs = items.map((entry) => ({ id: entry.id, name: name(entry) }));
  const select = (id: string) => {
    if (canEdit) channel.current?.update(focusStageItem(snapshot, id));
    else setLocalItem(id);
  };
  const captions = (
    <View
      pointerEvents="none"
      // One further down than the item goes, whose last row of pixels else shows at some densities.
      className="absolute inset-x-0 -bottom-px"
      onLayout={({ nativeEvent }) => {
        const { height } = nativeEvent.layout;
        setCaptionsHeight((highest) => Math.max(highest, height));
      }}
    >
      <LiveVoiceCaptions target={threadRef} />
    </View>
  );

  return (
    <>
      {!isOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open Stage`}
          onPress={() => setStageOpen(threadKey, true)}
          className="mr-3 min-h-9 justify-center self-end rounded-full border border-border bg-sheet px-3"
        >
          <Text className="text-xs font-t3-semibold text-foreground">{gt`Stage`}</Text>
        </Pressable>
      ) : (
        <StageFrame
          title={gt`Stage`}
          subtitle={[
            projectTitle,
            gt`${plural({ count: items.length }, { one: part`${{ count: items.length }} tab`, other: part`${{ count: items.length }} tabs` })}`,
          ]
            .filter(Boolean)
            .join(" · ")}
          onClose={() => setStageOpen(threadKey, false)}
          isCompact={isCompact}
        >
          <>
            {isCompact ? null : (
              <StageTabs items={tabs} selected={item.id} onSelect={select} isForThumb={false} />
            )}
            <View className="min-h-0 flex-1">
              {item.kind === "file" ? (
                <StageFile
                  key={item.id}
                  threadRef={threadRef}
                  cwd={cwd}
                  item={item}
                  coveredBottom={coveredBottom}
                  onExpandFold={(line) => {
                    if (canEdit)
                      channel.current?.update(expandStageFold(snapshot, item.path, line));
                  }}
                />
              ) : item.kind === "html" ? (
                <StageHtml key={item.id} threadRef={threadRef} item={item} />
              ) : item.kind === "diagram" ? (
                <StageDiagram
                  key={item.id}
                  item={item}
                  coveredBottom={coveredBottom}
                  captions={captions}
                  nameBelow={isCompact ? (hasTabs ? null : name(item)) : undefined}
                  scale={(!canEdit && localScale) || stageScale(snapshot, pane)}
                  onScale={(scale) => {
                    if (!canEdit) setLocalScale(scale);
                    else channel.current?.update(zoomStagePane(snapshot, pane.paneIndex, scale));
                  }}
                />
              ) : (
                <StageReview
                  key={item.id}
                  threadRef={threadRef}
                  item={item}
                  coveredBottom={coveredBottom}
                />
              )}
              {item.kind === "diagram" ? null : captions}
            </View>
            {!isCompact ? null : hasTabs ? (
              <StageTabs items={tabs} selected={item.id} onSelect={select} isForThumb />
            ) : item.kind === "diagram" ? null : (
              <View className="border-t border-border bg-sheet-solid px-4 py-1.5">
                <StageItemName name={name(item)} className="text-center" />
              </View>
            )}
          </>
        </StageFrame>
      )}
    </>
  );
}
