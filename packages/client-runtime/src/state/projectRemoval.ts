import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  mapAtomCommandResult,
} from "./runtime.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

type RemovableThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "projectId" | "lineage"
>;

type RemovableProject = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot"
> & {
  readonly environmentLabel?: string | null;
};

interface ProjectRemovalOptions<Thread extends RemovableThread, Member extends RemovableProject> {
  readonly members: ReadonlyArray<Member>;
  readonly groupMemberCount: number;
  readonly hasOtherMembers: boolean;
  readonly displayName: string;
  readonly threads: ReadonlyArray<Thread>;
  /** The members' threads, as their servers count them. Without it, those among `threads`. */
  readonly threadCount?: number;
  /** The shell sequence `threads` were read at, per environment. */
  readonly snapshotSequence?: (environmentId: EnvironmentId) => number | undefined;
}

export type ProjectRemovalPlan<
  Thread extends RemovableThread,
  Member extends RemovableProject,
> = ReturnType<typeof planProjectRemoval<Thread, Member>>;

/**
 * `planProjectRemoval` with its servers' thread count, or the failure that left it unknown, so a
 * confirmation never names fewer than it deletes. The rows and their sequences are from before the
 * count: the server then refuses a thread that changed since and is not in them.
 */
export async function countProjectRemoval<
  Thread extends RemovableThread,
  Member extends RemovableProject,
>(
  options: Omit<ProjectRemovalOptions<Thread, Member>, "threadCount">,
  countThreads: () => Promise<AtomCommandResult<number, unknown>>,
  resolve: M = mSource,
): Promise<AtomCommandResult<ProjectRemovalPlan<Thread, Member>, unknown>> {
  const members = [...options.members];
  const sequences = new Map(
    members.map(({ environmentId }) => [environmentId, options.snapshotSequence?.(environmentId)]),
  );
  const counted = await countThreads();
  // Nobody cancels a count: the session closed under it, and callers stay silent about interrupts.
  if (isAtomCommandInterrupted(counted)) {
    return AsyncResult.fail(
      new EnvironmentRpcUnavailableError({
        environmentId: members[0]?.environmentId ?? "",
        ...translatableMessage(msg("Check the connection and try again.")),
      }),
    );
  }
  return mapAtomCommandResult(counted, (threadCount) =>
    planProjectRemoval(
      {
        ...options,
        members,
        threadCount,
        snapshotSequence: (environmentId) => sequences.get(environmentId),
      },
      resolve,
    ),
  );
}

export function planProjectRemoval<Thread extends RemovableThread, Member extends RemovableProject>(
  options: ProjectRemovalOptions<Thread, Member>,
  resolve: M = mSource,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
  const projectThreads = threads.filter((thread) =>
    memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount =
    options.threadCount ??
    projectThreads.filter((thread) => isListedThreadLineage(thread.lineage)).length;
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
      : targetKind === "checkout"
        ? resolve(msg`Remove checkout "${{ label: targetLabel }}"?`)
        : resolve(msg`Remove project "${{ label: targetLabel }}"?`),
    ...(singleMember
      ? [
          resolve(msg`Path: ${{ path: singleMember.workspaceRoot }}`),
          ...(singleMember.environmentLabel
            ? [resolve(msg`Environment: ${{ environment: singleMember.environmentLabel }}`)]
            : []),
        ]
      : [resolve(msg`This removes ${{ count: members.length }} grouped project entries.`)]),
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from T3 Code. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from T3 Code. Provider sessions are kept."),
          ),
        ]),
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected.")),
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  // Read now, with `threads`: a later sequence would vouch for threads this confirm never counted.
  const sequences = new Map(
    members.map((member) => [
      member.environmentId,
      options.snapshotSequence?.(member.environmentId),
    ]),
  );
  /**
   * The deletes this confirm covers, and nothing else: a checkout that joins the group later is not
   * among them. Each has its server refuse threads the confirm did not count.
   */
  const deletions = members.map((member) => {
    const snapshotSequence = sequences.get(member.environmentId);
    return {
      member,
      input: {
        projectId: member.id,
        force: true as const,
        ...(snapshotSequence !== undefined && {
          expectedThreadIds: projectThreads.flatMap((thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id
              ? [thread.id]
              : [],
          ),
          snapshotSequence,
        }),
      },
    };
  });

  return { projectThreads, isWholeGroup, targetKind, confirmationMessage, deletions };
}
