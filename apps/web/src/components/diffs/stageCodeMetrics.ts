import { createContext } from "react";

/** Pierre uses the row height for virtual scroll offsets as well as CSS layout. */
export const StageCodeLineHeight = createContext(20);

/** The Stage's code size, for a viewer that has its own outside the Stage. */
export const StageCodeFontPx = createContext<number | undefined>(undefined);

/** Fold and hunk rows. `styledDiffCodeView.css` gives them the same height. */
export const separatorHeight = (lineHeight: number) => Math.max(24, lineHeight);
