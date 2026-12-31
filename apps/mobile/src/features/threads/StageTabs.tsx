import { useEffect, useEffectEvent, useRef } from "react";
import { Pressable, ScrollView, type ScrollViewInstance, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

/** Together 48 high to the touch. */
const THUMB_TAB_HEIGHT = 40;
const THUMB_SLOP = 4;

export function StageItemName(props: { readonly name: string; readonly className?: string }) {
  return (
    <Text
      accessibilityRole="header"
      numberOfLines={1}
      className={cn("text-xs font-t3-semibold text-foreground", props.className)}
    >
      {props.name}
    </Text>
  );
}

interface StageTabsProps {
  readonly items: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly selected: string;
  readonly onSelect: (id: string) => void;
  /** Right above a call's controls, and larger. */
  readonly isForThumb: boolean;
}

export function StageTabs({ items, selected, onSelect, isForThumb }: StageTabsProps) {
  const scroll = useRef<ScrollViewInstance>(null);
  const places = useRef(new Map<string, number>());
  const reveal = (id: string) => {
    const x = places.current.get(id);
    if (x !== undefined) scroll.current?.scrollTo({ x: Math.max(0, x - 48), animated: true });
  };
  const onSelected = useEffectEvent(reveal);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent can go to an item whose tab is out of view
  useEffect(() => onSelected(selected), [selected]);
  return (
    <View
      className={cn("shrink-0 border-border", isForThumb ? "border-t bg-sheet-solid" : "border-b")}
    >
      <ScrollView
        ref={scroll}
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        contentContainerClassName={cn("gap-1 px-3", isForThumb ? "" : "py-1.5")}
        contentContainerStyle={isForThumb ? { paddingVertical: THUMB_SLOP } : undefined}
      >
        {items.map(({ id, name }) => (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected: id === selected }}
            hitSlop={isForThumb ? { top: THUMB_SLOP, bottom: THUMB_SLOP } : undefined}
            className={cn(
              "justify-center rounded-full",
              isForThumb ? "max-w-72 px-4" : "max-w-48 min-h-9 px-3",
              id === selected && "bg-foreground/15",
            )}
            style={isForThumb ? { minHeight: THUMB_TAB_HEIGHT } : undefined}
            onLayout={({ nativeEvent }) => {
              places.current.set(id, nativeEvent.layout.x);
              if (id === selected) reveal(id);
            }}
            onPress={() => onSelect(id)}
          >
            <Text
              numberOfLines={1}
              className={cn("font-t3-semibold text-foreground", isForThumb ? "text-sm" : "text-xs")}
            >
              {name}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}
