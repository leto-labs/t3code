/**
 * For what scrolls in a Stage pane: room at its end for a call's controls and two lines of its words,
 * which float there while the Stage covers the chat. Otherwise nothing could be scrolled out from
 * under them. `LiveVoiceControls.css` has their zoom.
 */
export const CALL_OVERLAY_ROOM =
  "in-[[data-slot=sheet-popup]:has([data-live-voice-dock])]:pb-[calc((8.5rem+env(safe-area-inset-bottom))*var(--call-zoom,1))] in-[[data-preview-panel-maximized=true]:has(~[data-live-voice-dock])]:pb-[calc((8.5rem+env(safe-area-inset-bottom))*var(--call-zoom,1))]";
