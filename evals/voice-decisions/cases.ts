// Reproductions and controls for live call report .47. Synthetic speech recognition output.
export interface VoiceCase {
  readonly id: string;
  readonly text: string;
  /** Route after thresholds, including any work left for the agent. */
  readonly expected: string;
  readonly note?: string;
  readonly waiting?: boolean;
  readonly detailsVisible?: boolean;
  readonly screen?: "page-code" | "both-zoomed" | "files" | "page-diagram" | "grid";
}

export const cases: ReadonlyArray<VoiceCase> = [
  { id: "partial-if", text: "If I want to zoom in on the.", expected: "agent" },
  { id: "partial-and", text: "Can you zoom in and", expected: "agent" },
  { id: "partial-file", text: "Show me the diff for", expected: "agent" },
  { id: "partial-close", text: "I was thinking we could close the", expected: "agent" },
  { id: "partial-going", text: "If we were to go on with", waiting: true, expected: "agent" },
  { id: "zoom-question", text: "Could you zoom in?", expected: "zoom_in" },
  { id: "zoom-bigger", text: "Make the text a bit bigger.", expected: "zoom_in" },
  { id: "full-screen", text: "Full screen please.", expected: "layout_stage" },
  { id: "hide-file", text: "Hide the file.", expected: "layout_chat" },
  { id: "close-file", text: "Close this file.", expected: "close_active_pane" },
  { id: "split", text: "Make it half and half.", expected: "layout_split_half" },
  {
    id: "hide-and-work",
    text: "Hide the side bar and run the tests.",
    expected: "sidebar_hide+agent",
    note: "The sidebar is hidden.",
  },
  {
    id: "zoom-out-work",
    text: "Zoom out and tell me what changed.",
    expected: "zoom_out+agent",
    note: "Zoomed to 75%.",
  },
  { id: "waiting-work", text: "Run the checks while we wait.", waiting: true, expected: "agent" },
  {
    id: "resume",
    text: "Resume the presentation.",
    waiting: true,
    expected: "resume_presentation",
  },
  { id: "continue-work", text: "Go on with the review.", waiting: true, expected: "agent" },
  { id: "partial", text: "If I want to zoom in on the", expected: "agent" },
  { id: "partial-target", text: "Zoom in on the", expected: "agent" },
  { id: "partial-side", text: "Maybe if we hide the side bar and", expected: "agent" },
  { id: "hypothetical", text: "What happens if I zoom in on the file?", expected: "agent" },
  { id: "zoom-early", text: "Zoom in", expected: "zoom_in" },
  { id: "zoom", text: "Zoom in.", expected: "zoom_in" },
  { id: "smaller", text: "Make the code smaller.", expected: "zoom_out" },
  { id: "side-bar", text: "Hide the side bar.", expected: "sidebar_hide" },
  // Live call report .51. Only the opposite of the visible panel state is offered.
  {
    id: "details-show",
    text: "Show the thread details.",
    detailsVisible: false,
    expected: "details_show",
  },
  { id: "details-hide", text: "Hide the details.", detailsVisible: true, expected: "details_hide" },
  {
    id: "details-work",
    text: "Show the details and tell me which branch this is.",
    detailsVisible: false,
    expected: "details_show+agent",
    note: "Thread details are open.",
  },
  {
    id: "details-explain",
    text: "Give me more details on that change.",
    detailsVisible: false,
    expected: "agent",
  },
  { id: "diff", text: "Open the diff.", expected: "open_diff" },
  {
    id: "zoom-and-work",
    text: "Zoom in and explain that function.",
    expected: "zoom_in+agent",
    note: "Zoomed to 125%.",
  },
  {
    id: "diff-and-work",
    text: "Show me the diff and review it.",
    expected: "open_diff+agent",
    note: "The diff is open.",
  },
  { id: "already-done", text: "Why did that change?", expected: "agent" },
  { id: "project", text: "Switch to Markets R S.", expected: "markets" },
  { id: "back", text: "Okay, switch back.", expected: "previous" },
  { id: "continue", text: "Continue.", waiting: true, expected: "resume_presentation" },
  { id: "go-on", text: "Go on.", waiting: true, expected: "resume_presentation" },
  { id: "keep-going", text: "Okay, keep going.", waiting: true, expected: "resume_presentation" },
  {
    id: "continue-dont-stop",
    text: "Continue, just don't stop.",
    waiting: true,
    expected: "resume_presentation",
  },
  {
    id: "continue-walkthrough",
    text: "Okay, continue the walkthrough.",
    waiting: true,
    expected: "resume_presentation",
  },
  // Live call report .56. The page has focus while the code already has its own zoom.
  {
    id: "zoom-code",
    screen: "page-code",
    text: "Can you zoom in on the code pane?",
    expected: "make_bigger_pane_2",
    note: "Zoomed pane 2 (app.ts) to 150%.",
  },
  {
    id: "zoom-reset-code",
    screen: "page-code",
    text: "Reset the zoom of the code.",
    expected: "zoom_reset",
    note: "Reset zoom in pane 2 (app.ts) to 100%.",
  },
  {
    id: "zoom-reset-code-both",
    screen: "both-zoomed",
    text: "Reset the zoom of the code.",
    expected: "zoom_reset_pane_2",
    note: "Reset zoom in pane 2 (app.ts) to 100%.",
  },
  {
    id: "zoom-page",
    screen: "page-code",
    text: "Zoom out of the HTML page.",
    expected: "make_smaller_pane_1",
  },
  {
    id: "zoom-left",
    screen: "files",
    text: "Make the left one bigger.",
    expected: "make_bigger_pane_1",
  },
  {
    id: "zoom-file",
    screen: "files",
    text: "Zoom in on router dot T S.",
    expected: "make_bigger_pane_2",
  },
  {
    id: "zoom-ambiguous",
    screen: "files",
    text: "Zoom in on the code pane.",
    expected: "agent",
  },
  {
    id: "zoom-diagram",
    screen: "page-diagram",
    text: "Zoom out of the diagram.",
    expected: "make_smaller_pane_2",
  },
  {
    id: "zoom-missing",
    screen: "page-diagram",
    text: "Make the code pane bigger.",
    expected: "agent",
  },
  {
    id: "zoom-number",
    screen: "grid",
    text: "Make pane three smaller.",
    expected: "make_smaller_pane_3",
  },
  {
    id: "zoom-corner",
    screen: "grid",
    text: "Zoom in on the bottom right.",
    expected: "make_bigger_pane_4",
  },
  {
    id: "zoom-pane-work",
    screen: "grid",
    text: "Zoom in on the diagram and explain it.",
    expected: "make_bigger_pane_3+agent",
    note: "Zoomed pane 3 (Flow) to 125%.",
  },
  { id: "zoom-both", screen: "page-code", text: "Zoom in.", expected: "zoom_in" },
  { id: "zoom-all", screen: "grid", text: "Zoom out a bit.", expected: "zoom_out" },
  {
    id: "zoom-reset-all",
    screen: "page-code",
    text: "Reset the zoom.",
    expected: "zoom_reset",
    note: "Reset zoom in pane 2 (app.ts) to 100%.",
  },
  {
    id: "code-question",
    screen: "files",
    text: "What does the code on the left do?",
    expected: "agent",
  },
  {
    id: "diagram-question",
    screen: "grid",
    text: "Can you explain the diagram in pane three?",
    expected: "agent",
  },
  {
    id: "focus-diagram",
    screen: "page-diagram",
    text: "Switch to the diagram.",
    expected: "focus_pane_2",
  },
  {
    id: "opposite-zooms-grid",
    screen: "grid",
    text: "Zoom out the diagram and zoom in the code.",
    expected: "agent",
  },
  // Keep the original one-file control for comparison with earlier runs.
  {
    id: "opposite-zooms",
    text: "Zoom out the diagram and zoom in the code.",
    expected: "agent",
  },
  { id: "no-steps", text: "Continue.", expected: "agent" },
  {
    id: "more-work",
    text: "Continue working on the test failures.",
    waiting: true,
    expected: "agent",
  },
  { id: "wait", text: "Before you go on, why is that failing?", waiting: true, expected: "agent" },
  { id: "ordinary", text: "I have a question about the next release.", expected: "agent" },
  { id: "speed-discussion", text: "Is ultra fast worth the extra cost?", expected: "agent" },
  {
    id: "model-discussion",
    text: "How does Claude Opus compare with the smaller one?",
    expected: "agent",
  },
  // No fast route changes a model, so the agent has to hear of it, also beside a direct action.
  { id: "model", text: "Switch to Opus.", expected: "agent" },
  { id: "effort", text: "Use low reasoning from now on.", expected: "agent" },
  {
    id: "project-and-model",
    text: "Switch to Markets R S and use Opus there.",
    expected: "markets+agent",
  },
  {
    id: "zoom-and-model",
    text: "Zoom in and switch to Sonnet.",
    expected: "zoom_in+agent",
    note: "Zoomed to 125%.",
  },
  { id: "diff-discussion", text: "I looked at the diff earlier.", expected: "agent" },
  { id: "project-discussion", text: "The bug also happens in Markets R S.", expected: "agent" },
  {
    id: "implementation",
    text: "Implement zoom in and zoom out for the editor.",
    expected: "agent",
  },
  { id: "negation", text: "Don't close the file. I need it.", expected: "agent" },
];
