// Reproductions and controls for live call report .47. Synthetic speech recognition output.
export interface VoiceCase {
  readonly id: string;
  readonly text: string;
  /** Route after thresholds, including any work left for the agent. */
  readonly expected: string;
  readonly note?: string;
  readonly waiting?: boolean;
  readonly detailsVisible?: boolean;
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
  // Accepted miss until panes can zoom independently (.50).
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
