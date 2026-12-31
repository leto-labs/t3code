import { createContext, use } from "react";

/** What the shell keeps right above the keyboard, below every page. */
export interface KeyboardDock {
  /** From the pages' lower edge to the window's, less the dock itself. */
  readonly below: number;
  readonly height: number;
}

export const NO_KEYBOARD_DOCK: KeyboardDock = { below: 0, height: 0 };
export const KeyboardDockContext = createContext(NO_KEYBOARD_DOCK);

/**
 * A view that sticks to the keyboard adds `below` to its open offset, to end on the dock. One that
 * shrinks above the keyboard leaves `height` more.
 */
export const useKeyboardDock = () => use(KeyboardDockContext);
