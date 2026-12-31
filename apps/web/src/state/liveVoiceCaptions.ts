import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

export const LiveVoiceCaptionsSize = Schema.Literals(["off", "normal", "large", "very-large"]);
export type LiveVoiceCaptionsSize = typeof LiveVoiceCaptionsSize.Type;

/**
 * Where the user has moved the captions, and null at the bottom center. Shares of the Stage: where
 * they begin from the left, and how far above its end they end.
 */
const LiveVoiceCaptionsPlace = Schema.NullOr(
  Schema.Struct({ left: Schema.Finite, bottom: Schema.Finite }),
);

const SIZE_KEY = "t3code:live-voice-captions-size:v1";
const PLACE_KEY = "t3code:live-voice-captions-place:v1";

/** Before there were sizes, this device kept only whether they are large. */
const initialSize = (): LiveVoiceCaptionsSize =>
  readLocalStorageValue("t3code:live-voice-large-captions:v1", false, Schema.Boolean)
    ? "large"
    : "normal";

/**
 * The size of the captions over the Stage on this device.
 *
 * @public For the agent's Stage tools.
 */
export const getLiveVoiceCaptionsSize = () =>
  readLocalStorageValue(SIZE_KEY, initialSize(), LiveVoiceCaptionsSize);
export const setLiveVoiceCaptionsSize = (size: LiveVoiceCaptionsSize) =>
  writeLocalStorageValue(SIZE_KEY, size, "normal", LiveVoiceCaptionsSize);
export const useLiveVoiceCaptionsSize = () =>
  useLocalStorage(SIZE_KEY, initialSize(), LiveVoiceCaptionsSize)[0];

export const useLiveVoiceCaptionsPlace = () =>
  useLocalStorage(PLACE_KEY, null, LiveVoiceCaptionsPlace);
