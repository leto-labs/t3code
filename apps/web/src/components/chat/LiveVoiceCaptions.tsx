import type { LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import {
  createLiveVoiceCaptions,
  type LiveVoiceCaptions as Words,
} from "@t3tools/client-runtime/live-voice-captions";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT } from "gt-react";
import { CaptionsIcon, CaptionsOffIcon, TypeIcon, Undo2Icon } from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { liveVoiceCalls, useLiveVoiceRepliesMuted } from "../../state/liveVoice";
import { noteStageViewChange } from "../../state/stage";
import {
  LiveVoiceCaptionsSize,
  setLiveVoiceCaptionsSize,
  useLiveVoiceCaptionsPlace,
  useLiveVoiceCaptionsSize,
} from "../../state/liveVoiceCaptions";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import "./LiveVoiceCaptions.css";

/**
 * They follow the window, not the Stage's zoom. With large ones on a 100 inch picture, a capital is
 * 38 mm high, which is 26 arc minutes from 5 m away.
 */
const LOOKS = {
  normal: {
    width: 36,
    room: "max(7.5rem, 9vh)",
    className: "text-[max(1rem,min(1.2vw,1.8vh))]/[1.4]",
    lines: "max-h-[2lh]",
  },
  large: {
    width: 30,
    room: "max(8rem, 24vh)",
    className: "text-[max(1.25rem,min(3vw,4.4vh))]/[1.3]",
    lines: "max-h-[3lh]",
  },
  "very-large": {
    width: 24,
    room: "max(8rem, 34vh)",
    className: "text-[max(1.25rem,min(4.5vw,6.6vh))]/[1.3]",
    lines: "max-h-[3lh]",
  },
};
const ARROWS: Partial<Record<string, readonly [x: number, y: number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};
/** Of the Stage, for one press of an arrow key. */
const ARROW_STEP = 1 / 40;
const DRAG_PX = 3;
/** Captions this near to the end of the Stage lie over the last lines there. */
const AT_END = 0.1;

const isSilent = ({ user, reply }: Words) => user === "" && reply === "";
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** What the captions can be moved in: their layer without its padding. */
function areaOf(layer: HTMLElement) {
  const box = layer.getBoundingClientRect();
  const padding = Number.parseFloat(getComputedStyle(layer).paddingLeft);
  return new DOMRect(
    box.x + padding,
    box.y + padding,
    box.width - 2 * padding,
    box.height - 2 * padding,
  );
}

/** How far a box can go that way without leaving the area. */
const within = (area: DOMRect, box: DOMRect, x: number, y: number) => ({
  x: clamp(x, area.left - box.left, Math.max(area.left, area.right - box.width) - box.left),
  y: clamp(y, Math.min(area.bottom, area.top + box.height) - box.bottom, area.bottom - box.bottom),
});

/** What the user said goes where it does not fit whole above the reply, and leaves no space behind. */
function fitQuestion(lines: HTMLElement | null) {
  const question = lines?.querySelector<HTMLElement>("[data-question]");
  if (!lines || !question) return;
  // The same element can still be hidden from the question before.
  question.hidden = false;
  question.hidden = lines.childElementCount > 1 && lines.scrollHeight > lines.clientHeight + 1;
}

/**
 * What is being said on a call, over the Stage that hides the chat. Render it beside the call's
 * controls, in the panel of the Stage, with a key for the target. It is there without words too, for
 * the room it needs at the end of the Stage not to come and go with them.
 */
export function LiveVoiceCaptions(props: {
  readonly target: LiveVoiceTarget;
  readonly canMute: boolean;
  /** The call's controls grow with it, and the captions stay above them. */
  readonly stageScale: number;
}) {
  const size = useLiveVoiceCaptionsSize();
  const [place, setPlace] = useLiveVoiceCaptionsPlace();
  const isMuted = useLiveVoiceRepliesMuted()[0] && props.canMute;
  const layer = useRef<HTMLDivElement>(null);
  const { environmentId, threadId } = props.target;
  const bottom = place?.bottom ?? 0;
  // The Stage is no higher than the window.
  const room =
    size === "off" || bottom >= AT_END
      ? null
      : `calc(${LOOKS[size].room} + ${Math.max(0, bottom) * 100}vh)`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the panes beside this layer make the room, and the agent hears what is left to see
  useLayoutEffect(() => {
    const panel = layer.current?.closest<HTMLElement>("[data-preview-panel-mode]");
    if (!panel || room === null) return;
    const target = { environmentId, threadId };
    panel.style.setProperty("--captions-room", room);
    noteStageViewChange(target);
    return () => {
      panel.style.removeProperty("--captions-room");
      noteStageViewChange(target);
    };
  }, [room, environmentId, threadId]);
  if (size === "off") return null;
  const look = LOOKS[size];
  return (
    <div
      ref={layer}
      data-live-voice-captions
      data-live-voice-captions-at-end={room === null ? undefined : true}
      className={cn(
        "pointer-events-none absolute inset-x-0 top-0 z-35 flex flex-col justify-end p-3 after:shrink after:basis-(--end)",
        look.className,
      )}
      style={
        {
          "--stage-scale": props.stageScale,
          "--width": `min(${look.width}em, 100%)`,
          "--left": place === null ? "(100% - var(--width)) / 2" : `${place.left * 100}%`,
          "--end": `${bottom * 100}%`,
        } as CSSProperties
      }
    >
      <CaptionsBox
        target={props.target}
        width={look.width}
        lines={cn(look.lines, isMuted && "max-sm:max-h-[4lh]")}
        onMove={setPlace}
      />
    </div>
  );
}

/**
 * As wide and high as its words, up to a limit. It begins at a fixed edge and lines move up as they
 * fill, so no word moves sideways. Screen readers find it, but do not talk over the call to read it out.
 */
function CaptionsBox(props: {
  readonly target: LiveVoiceTarget;
  readonly width: number;
  readonly lines: string;
  readonly onMove: (place: { readonly left: number; readonly bottom: number } | null) => void;
}) {
  const { target, onMove } = props;
  const gt = useGT();
  const [captions] = useState(() => createLiveVoiceCaptions(liveVoiceCalls, target));
  const latest = useSyncExternalStore(captions.subscribe, captions.getSnapshot);
  // Words that go away while the user moves the box would take it out of their hand.
  const [isHeld, setHeld] = useState(false);
  const [shown, setShown] = useState(latest);
  if (shown !== latest && !(isHeld && isSilent(latest))) setShown(latest);
  const { user, reply } = shown;
  const isRightToLeft = textDirection(reply || user) === "rtl";
  const row = useRef<HTMLDivElement>(null);
  const lines = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    readonly id: number;
    readonly x: number;
    readonly y: number;
    moved: boolean;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the laid out lines tell what fits, and before paint nothing flickers
  useLayoutEffect(() => fitQuestion(lines.current));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- on a Stage of another size the same words have other lines
  useLayoutEffect(() => {
    const layer = row.current?.parentElement;
    return layer ? observeResize(layer, () => fitQuestion(lines.current)) : undefined;
  }, []);

  const moveTo = (box: DOMRect, x: number, y: number) => {
    const layer = row.current?.parentElement;
    if (!layer) return;
    const area = areaOf(layer);
    const by = within(area, box, x, y);
    const limit = Math.min(
      area.width,
      props.width * Number.parseFloat(getComputedStyle(layer).fontSize),
    );
    const left = box.left + by.x + (isRightToLeft ? box.width - limit : 0);
    onMove({
      left: (left - area.left) / area.width,
      bottom: (area.bottom - box.bottom - by.y) / area.height,
    });
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>, isMeant: boolean) => {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = null;
    const box = event.currentTarget;
    setHeld(box === box.ownerDocument.activeElement);
    const at = box.getBoundingClientRect();
    box.style.removeProperty("translate");
    box.style.removeProperty("will-change");
    if (current.moved && isMeant) moveTo(at, 0, 0);
  };

  return (
    <div
      ref={row}
      dir={isRightToLeft ? "rtl" : "ltr"}
      className="flex before:shrink before:basis-[calc(var(--left))] rtl:before:basis-[calc(100%-var(--width)-(var(--left)))]"
    >
      {isSilent(shown) ? null : (
        <div
          data-live-voice-captions-box
          role="group"
          aria-label={gt`What is being said`}
          aria-description={gt`Drag it or press the arrow keys to move it. Double-click to move it back.`}
          aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
          tabIndex={0}
          className="pointer-events-auto max-w-(--width) shrink-0 cursor-grab touch-none border border-foreground/20 bg-background text-foreground shadow-lg outline-none transition-opacity duration-200 select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing motion-reduce:transition-none starting:opacity-0"
          // Only for the keyboard: a click leaves the focus where the user works.
          onMouseDown={(event) => event.preventDefault()}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              moved: false,
            };
            setHeld(true);
          }}
          onPointerMove={(event) => {
            const current = drag.current;
            const layer = row.current?.parentElement;
            if (current?.id !== event.pointerId || !layer) return;
            const [x, y] = [event.clientX - current.x, event.clientY - current.y];
            if (!current.moved && Math.hypot(x, y) < DRAG_PX) return;
            current.moved = true;
            const { style } = event.currentTarget;
            // Moved by the compositor: nothing below it is laid out or painted again.
            style.willChange = "translate";
            style.translate = "none";
            const by = within(areaOf(layer), event.currentTarget.getBoundingClientRect(), x, y);
            style.translate = `${by.x}px ${by.y}px`;
          }}
          onPointerUp={(event) => endDrag(event, true)}
          onLostPointerCapture={(event) => endDrag(event, true)}
          onPointerCancel={(event) => endDrag(event, false)}
          onDoubleClick={() => onMove(null)}
          onKeyDown={(event) => {
            const arrow = ARROWS[event.key];
            const layer = row.current?.parentElement;
            if (!arrow || !layer) return;
            event.preventDefault();
            const [x, y] = arrow;
            moveTo(
              event.currentTarget.getBoundingClientRect(),
              x * ARROW_STEP * layer.clientWidth,
              y * ARROW_STEP * layer.clientHeight,
            );
          }}
        >
          {/* From the bottom up, so that only the last lines of a long text are in view. */}
          <div ref={lines} className={cn("flex flex-col-reverse overflow-hidden", props.lines)}>
            {user === "" ? null : (
              <p
                data-question
                dir={textDirection(user)}
                className="order-1 shrink-0 wrap-break-word text-muted-foreground"
              >
                {user}
              </p>
            )}
            {reply === "" ? null : (
              <p dir={textDirection(reply)} className="shrink-0 wrap-break-word">
                {reply}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function useLiveVoiceCaptionsSizeLabels(): Record<LiveVoiceCaptionsSize, string> {
  const gt = useGT();
  return {
    off: gt({ context: "no captions of a voice call" })`Off`,
    normal: gt({ context: "size of the captions of a voice call" })`Normal`,
    large: gt({ context: "size of the captions of a voice call" })`Large`,
    "very-large": gt({ context: "size of the captions of a voice call" })`Very large`,
  };
}

/** A letter that grows with the size. */
const SIZE_SYMBOLS: Record<LiveVoiceCaptionsSize, ReactNode> = {
  off: <CaptionsOffIcon className="size-4" />,
  normal: <TypeIcon className="size-3" />,
  large: <TypeIcon className="size-4" />,
  "very-large": <TypeIcon className="size-5" />,
};

/** One column for symbols of any size, for the words beside them to line up. */
function SymbolColumn(props: { readonly children: ReactNode }) {
  return (
    <span
      aria-hidden
      className="flex size-5 shrink-0 items-center justify-center text-muted-foreground"
    >
      {props.children}
    </span>
  );
}

/** What a menu offers for the captions. */
function CaptionsMenuItems() {
  const gt = useGT();
  const size = useLiveVoiceCaptionsSize();
  const [place, setPlace] = useLiveVoiceCaptionsPlace();
  const labels = useLiveVoiceCaptionsSizeLabels();
  return (
    <>
      <MenuRadioGroup value={size} onValueChange={setLiveVoiceCaptionsSize}>
        {LiveVoiceCaptionsSize.literals.map((value) => (
          <MenuRadioItem key={value} value={value} closeOnClick>
            <span className="flex items-center gap-2">
              <SymbolColumn>{SIZE_SYMBOLS[value]}</SymbolColumn>
              <span className="flex-1">{labels[value]}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator />
      <MenuItem disabled={place === null} onClick={() => setPlace(null)}>
        <SymbolColumn>
          <Undo2Icon className="size-4" />
        </SymbolColumn>
        {gt({ context: "captions the user has moved, to the bottom center" })`Move back`}
      </MenuItem>
    </>
  );
}

/** The same in the menu of a narrow pill. */
export function LiveVoiceCaptionsSubmenu() {
  const gt = useGT();
  const size = useLiveVoiceCaptionsSize();
  return (
    <MenuSub>
      <MenuSubTrigger>
        {size === "off" ? <CaptionsOffIcon /> : <CaptionsIcon />}
        {gt`Captions`}
      </MenuSubTrigger>
      <MenuSubPopup>
        <CaptionsMenuItems />
      </MenuSubPopup>
    </MenuSub>
  );
}

/** Only for where the Stage hides the chat. The chat has the words themselves. */
export function LiveVoiceCaptionsButton() {
  const gt = useGT();
  const size = useLiveVoiceCaptionsSize();
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <Button type="button" variant="ghost" size="icon-xs" aria-label={gt`Captions`} />
            }
          />
        }
        label={gt`Captions`}
      >
        {size === "off" ? <CaptionsOffIcon /> : <CaptionsIcon />}
      </SharedTooltipTrigger>
      <MenuPopup side="top" sideOffset={8}>
        <CaptionsMenuItems />
      </MenuPopup>
    </Menu>
  );
}
