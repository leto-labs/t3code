import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ManagedLaunchReviewFindingSeverity } from "@t3tools/contracts/managedLaunch";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [McpInvocationContext.McpInvocationContext];

const Ref = Schema.String.annotate({
  description: "A commit, branch, or tag. Must not start with `-`.",
});
const MaxBytes = Schema.Int.annotate({
  description: "Output cap in bytes (default 65536, at most 131072).",
});
const RelativePath = Schema.String.annotate({
  description: "A path relative to the review worktree root.",
});

const GitDiffTool = Tool.make("t3_review_git_diff", {
  description:
    "Show the diff under review. `base` defaults to the comparison base and `head` to the handoff commit. Use `statOnly` for a summary first.",
  parameters: Schema.Struct({
    base: Schema.optional(Ref),
    head: Schema.optional(Ref),
    paths: Schema.optional(Schema.Array(RelativePath)),
    statOnly: Schema.optional(Schema.Boolean),
    unified: Schema.optional(Schema.Int),
    maxBytes: Schema.optional(MaxBytes),
  }),
  success: Schema.Struct({
    diff: Schema.String,
    truncated: Schema.Boolean,
    base: Schema.String,
    head: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read the review diff")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const GitShowTool = Tool.make("t3_review_git_show", {
  description:
    "Show a commit, or a file at a commit with `path`. `ref` defaults to the handoff commit.",
  parameters: Schema.Struct({
    ref: Schema.optional(Ref),
    path: Schema.optional(RelativePath),
    statOnly: Schema.optional(Schema.Boolean),
    maxBytes: Schema.optional(MaxBytes),
  }),
  success: Schema.Struct({
    output: Schema.String,
    truncated: Schema.Boolean,
    ref: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Show a review commit")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const GitLogTool = Tool.make("t3_review_git_log", {
  description:
    "List commits in `base..head`, which default to the comparison base and the handoff commit.",
  parameters: Schema.Struct({
    base: Schema.optional(Ref),
    head: Schema.optional(Ref),
    maxCount: Schema.optional(
      Schema.Int.annotate({ description: "Commits to list (default 50, at most 100)." }),
    ),
    paths: Schema.optional(Schema.Array(RelativePath)),
  }),
  success: Schema.Struct({
    commits: Schema.Array(
      Schema.Struct({
        sha: Schema.String,
        author: Schema.String,
        date: Schema.String,
        subject: Schema.String,
      }),
    ),
    base: Schema.String,
    head: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read the review git log")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const ReadFileTool = Tool.make("t3_review_read_file", {
  description:
    "Read a file in the review worktree. `startLine` and `endLine` are 1-based and inclusive.",
  parameters: Schema.Struct({
    path: RelativePath,
    startLine: Schema.optional(Schema.Int),
    endLine: Schema.optional(Schema.Int),
    maxBytes: Schema.optional(MaxBytes),
  }),
  success: Schema.Struct({
    path: Schema.String,
    content: Schema.String,
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a review file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const ListFilesTool = Tool.make("t3_review_list_files", {
  description: "List the entries of a directory in the review worktree.",
  parameters: Schema.Struct({
    path: Schema.optional(RelativePath),
    maxEntries: Schema.optional(
      Schema.Int.annotate({ description: "Entries to list (default 200, at most 1000)." }),
    ),
  }),
  success: Schema.Struct({
    path: Schema.String,
    entries: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        type: Schema.Literals(["file", "directory", "symlink"]),
      }),
    ),
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List review files")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const SearchFilesTool = Tool.make("t3_review_search_files", {
  description:
    "Search file contents in the review worktree. `query` is literal text unless `regex` is true.",
  parameters: Schema.Struct({
    query: TrimmedNonEmptyString,
    path: Schema.optional(RelativePath),
    regex: Schema.optional(Schema.Boolean),
    maxMatches: Schema.optional(
      Schema.Int.annotate({ description: "Matches to return (default 50, at most 200)." }),
    ),
  }),
  success: Schema.Struct({
    matches: Schema.Array(
      Schema.Struct({ path: Schema.String, line: Schema.Int, text: Schema.String }),
    ),
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Search review files")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const OpenspecValidateTool = Tool.make("t3_review_openspec_validate", {
  description:
    'Run `openspec validate` in a network-less read-only sandbox. `args` defaults to `["--specs", "--strict"]`.',
  parameters: Schema.Struct({ args: Schema.optional(Schema.Array(Schema.String)) }),
  success: Schema.Struct({
    exitCode: Schema.NullOr(Schema.Int),
    stdout: Schema.String,
    stderr: Schema.String,
    truncated: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Validate review specs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewDocsOnly);

const ReviewFinding = Schema.Struct({
  severity: ManagedLaunchReviewFindingSeverity,
  pathOrInvariant: TrimmedNonEmptyString,
  evidence: TrimmedNonEmptyString,
  requestedCorrection: TrimmedNonEmptyString,
});

const VerdictOutput = Schema.Struct({
  accepted: Schema.Literal(true),
  beadId: Schema.String,
  handoffCommit: Schema.String,
  reviewDepth: Schema.String,
  output: Schema.String,
});

const SubmitPassTool = Tool.make("t3_review_submit_pass", {
  description:
    "Record that the handoff passes review. Call once, last, after reviewing the diff. Ends this review.",
  parameters: Schema.Struct({ summary: TrimmedNonEmptyString }),
  success: Schema.Struct({ ...VerdictOutput.fields, verdict: Schema.Literal("pass") }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Submit a review pass")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

const SubmitReworkTool = Tool.make("t3_review_submit_rework", {
  description:
    "Send the handoff back for rework. Needs at least one p0 or p1 finding. Call once, last. Ends this review.",
  parameters: Schema.Struct({
    summary: TrimmedNonEmptyString,
    findings: Schema.NonEmptyArray(ReviewFinding),
  }),
  success: Schema.Struct({
    ...VerdictOutput.fields,
    verdict: Schema.Literal("rework"),
    findingCount: Schema.Int,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Request review rework")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.reviewThreadsOnly);

export const ReviewToolkit = Toolkit.make(
  GitDiffTool,
  GitShowTool,
  GitLogTool,
  ReadFileTool,
  ListFilesTool,
  SearchFilesTool,
  OpenspecValidateTool,
  SubmitPassTool,
  SubmitReworkTool,
);
