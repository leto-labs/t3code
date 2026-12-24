import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  deriveProjectGroupLabel,
  pickableProjectGroups,
  type ProjectGroup,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  countProjectRemoval,
  type ProjectRemovalPlan,
} from "@t3tools/client-runtime/state/projects";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentProject,
  shellSnapshotSequence,
} from "@t3tools/client-runtime/state/shell";
import { msg, plural, part } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import type { AddProjectRoutes, SettingsRoutes } from "../../routes.ts";
import { environmentPresentations, environmentShell } from "../../state/environments.ts";
import { projectEnvironment, projectGroupsAtom } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, olderSettledThreads } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import {
  ActionRow,
  ConfirmRow,
  FieldRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { ProjectRepositoriesSection } from "./ProjectRepositoriesSection.tsx";

type Navigation = StackNavigationProp<SettingsRoutes & AddProjectRoutes>;

const checkoutCount = (count: number, m: MessageResolver) =>
  m(
    msg`${plural({ count }, { one: part`${{ count }} checkout`, other: part`${{ count }} checkouts` })}`,
  );

export function ProjectsScreen() {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const groups = useAtomValue(projectGroupsAtom);
  const open = pickableProjectGroups(groups);
  const archived = groups.filter((group) => group.archived);
  const row = (group: ProjectGroup<EnvironmentProject>) => (
    <GroupedRow
      key={group.key}
      icon={group.pinned ? "pin" : "folder"}
      title={group.label}
      subtitle={checkoutCount(group.members.length, m)}
      chevron
      onPress={() => navigation.push("Project", { groupKey: group.key })}
    />
  );
  return (
    <SettingsPage lazy>
      <GroupedSection key="add">
        <GroupedRow
          icon="plus"
          title={m(msg("Add project"))}
          subtitle={m(msg("Clone a repository, open a folder, or start a new one"))}
          chevron
          onPress={() => navigation.push("AddProject", undefined)}
        />
      </GroupedSection>
      {groups.length === 0 ? (
        <Note>{m(msg("Connect an environment with projects to manage them."))}</Note>
      ) : null}
      {open.length > 0 ? (
        <GroupedSection footer={m(msg("Grouped as Settings → General says."))}>
          {open.map(row)}
        </GroupedSection>
      ) : null}
      {archived.length > 0 ? (
        <GroupedSection
          title={m(msg({ context: "section heading for archived projects" })`Archived`)}
        >
          {archived.map(row)}
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}

function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure, mNow) ?? failure.message)
    : mNow(msg("An error occurred."));
}

export function ProjectScreen() {
  const { groupKey } = useRoute().params as SettingsRoutes["Project"];
  const m = useMessages();
  const group = useAtomValue(projectGroupsAtom).find((entry) => entry.key === groupKey);
  if (group === undefined) {
    return (
      <SettingsPage lazy>
        <Note>{m(msg("This project is no longer on a connected environment."))}</Note>
      </SettingsPage>
    );
  }
  return <ProjectOverview key={group.key} group={group} />;
}

function ProjectOverview(props: { readonly group: ProjectGroup<EnvironmentProject> }) {
  const navigation = useNavigation<Navigation>();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const members = props.group.members.map((member) => member.project);
  const displayName = deriveProjectGroupLabel({
    groupKey: props.group.key,
    representative: members[0]!,
    members,
  });
  const [name, setName] = useState(displayName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labelOf = (project: EnvironmentProject) =>
    presentations.get(project.environmentId)?.entry.target.label ?? null;
  const connected = (project: EnvironmentProject) =>
    presentations.get(project.environmentId)?.connection.phase === "connected";
  const canOrganize = members.every(
    (member) =>
      connected(member) &&
      presentations.get(member.environmentId)?.serverConfig?.environment.capabilities
        .projectOrganization === true,
  );

  const runAll = async (
    steps: ReadonlyArray<{
      readonly title: string;
      readonly run: () => Promise<AtomCommandResult<unknown, unknown>>;
    }>,
  ) => {
    if (pending) return false;
    setPending(true);
    setError(null);
    for (const { title, run } of steps) {
      const failure = failureText(await run());
      if (failure !== null) {
        setPending(false);
        setError(`${title}: ${failure}`);
        return false;
      }
    }
    setPending(false);
    return true;
  };
  const update = (input: {
    readonly title?: string;
    readonly pinned?: boolean;
    readonly archived?: boolean;
  }) =>
    runAll(
      members.map((member) => ({
        title: member.title,
        run: () =>
          runAtomCommand(appAtomRegistry, projectEnvironment.update, {
            environmentId: member.environmentId,
            input: { projectId: member.id, ...input },
          }),
      })),
    );
  // What each row's prompt counted when it was armed; its confirmation removes exactly that.
  const [removals, setRemovals] = useState<
    ReadonlyMap<string, ProjectRemovalPlan<EnvironmentThreadShell, EnvironmentProject>>
  >(new Map());
  const removalRow = (key: string, targets: ReadonlyArray<EnvironmentProject>) => {
    const removal = removals.get(key);
    return {
      confirmTitle: removal?.confirmationMessage ?? "",
      onArm: async () => {
        setError(null);
        const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
        const counted = await countProjectRemoval(
          {
            members: targets.map((member) => ({ ...member, environmentLabel: labelOf(member) })),
            groupMemberCount: members.length,
            hasOtherMembers: false,
            displayName,
            threads,
            snapshotSequence: (environmentId) =>
              shellSnapshotSequence(
                appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)),
              ),
          },
          () => olderSettledThreads.countThreads(appAtomRegistry, targets, threads),
          m,
        );
        if (counted._tag === "Failure") {
          setError(failureText(counted));
          return false;
        }
        setRemovals((current) => new Map(current).set(key, counted.value));
        return true;
      },
      onConfirm: () => {
        if (removal === undefined) return;
        // Not `targets`: a checkout may have joined the group since the prompt was shown.
        const { deletions } = removal;
        void runAll(
          deletions.map(({ member, input }) => ({
            title: member.title,
            run: () =>
              runAtomCommand(appAtomRegistry, projectEnvironment.delete, {
                environmentId: member.environmentId,
                input,
              }),
          })),
        ).then((removed) => {
          const isRemoved = (current: EnvironmentProject) =>
            deletions.some(
              ({ member }) =>
                member.environmentId === current.environmentId && member.id === current.id,
            );
          if (removed && members.every(isRemoved)) navigation.goBack();
        });
      },
    };
  };
  const trimmed = name.trim();

  return (
    <SettingsPage lazy>
      <GroupedSection title={m(msg("Project"))} footer={checkoutCount(members.length, m)}>
        <FieldRow
          placeholder={m(msg("Project name"))}
          defaultValue={displayName}
          onChange={setName}
        />
        <ActionRow
          icon="checkmark.circle"
          title={m(msg("Save project name"))}
          busy={pending}
          disabled={trimmed === "" || trimmed === displayName || !members.every(connected)}
          onPress={() => void update({ title: trimmed })}
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Organize"))}
        {...(canOrganize
          ? {}
          : { footer: m(msg("Connect every machine with this project to change this.")) })}
      >
        <ToggleRow
          title={m(msg({ context: "verb, keep the project at the top" })`Pin`)}
          description={m(msg("Pinned projects come first in project pickers."))}
          value={props.group.pinned}
          disabled={!canOrganize || pending}
          onChange={(pinned) => void update({ pinned })}
        />
        <ToggleRow
          title={m(msg("Archive project"))}
          description={m(msg("Hidden from project pickers. Threads and files are kept."))}
          value={props.group.archived}
          disabled={!canOrganize || pending}
          onChange={(archived) => void update({ archived })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Checkouts"))}>
        {members.flatMap((member) => [
          <TextBlock
            key={`${member.environmentId}:${member.id}`}
            title={labelOf(member) ?? m(msg("Environment"))}
            lines={[member.workspaceRoot]}
          />,
          ...(members.length > 1
            ? [
                <ConfirmRow
                  key={`${member.environmentId}:${member.id}:remove`}
                  icon="minus.circle"
                  title={m(msg("Remove checkout"))}
                  destructive
                  disabled={pending || !connected(member)}
                  {...removalRow(`${member.environmentId}:${member.id}`, [member])}
                />,
              ]
            : []),
        ])}
      </GroupedSection>
      {members.map((member) => (
        <ProjectRepositoriesSection
          key={`${member.environmentId}:${member.id}`}
          member={member}
          title={
            members.length === 1
              ? m(msg("Repositories"))
              : m(msg`Repositories · ${{ environment: labelOf(member) ?? m(msg("Environment")) }}`)
          }
        />
      ))}
      <GroupedSection>
        <ConfirmRow
          icon="trash"
          title={m(msg("Remove project"))}
          destructive
          disabled={pending || !members.every(connected)}
          {...removalRow("project", members)}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}
