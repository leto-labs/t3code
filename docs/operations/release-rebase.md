# Fork stack and rebase

The fork is a short stack of feature commits on an upstream release tag (`fork/<tag>`, for
example `fork/v0.1.3`). Each commit is one feature, builds on its own, and owns its tests and its
OpenSpec capability spec (`openspec/specs/<capability>/spec.md`). Live voice is a separate branch
on top of the stack (`fork/<tag>-live-voice`).

## Changing a feature

Commit the change, including any update to the feature's spec, as
`fixup! <title of the stack commit that owns it>`, then fold it in with
`GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash <tag>`. Place each new feature commit
immediately before the final `docs(readme): list fork features and commit index` commit.
Before shipping, check every commit:

```sh
git rebase --exec 'vp exec effect-tsgo vp check --no-fmt' <tag>
T3CODE_PLAYWRIGHT_EXECUTABLE=/usr/bin/google-chrome vp run check:changed <tag>
```

`T3CODE_PLAYWRIGHT_EXECUTABLE` points browser tests at a system Chrome on hosts where Playwright
cannot download its own.

After every history rewrite, run `node scripts/update-fork-readme.mjs <tag>` and amend the final
README index commit with the new hashes. Regenerate the index before rebasing any dependent branch.

## Moving to a new upstream release

The [fork-rebase skill](../../.agents/skills/fork-rebase/SKILL.md) does this unattended. Run it
from a daily scheduled task, so that each stable upstream release arrives as checked and pushed
`fork/<new-tag>` branches, or as a question. Release tagging stays manual. By hand:

1. Tag each fork branch tip (`archive/fork-<tag>-<date>`) so nothing is lost.
2. Create `fork/<new-tag>` from the old stack in a sibling worktree, then rebase it onto the new
   tag (`git rebase --onto <new-tag> <old-tag> fork/<new-tag>`).
3. Regenerate the README index using the new upstream tag and amend the final commit.
4. Rebase the live voice branch onto the new stack tip last.

Use stable release tags only. Nightlies and previews can carry large internal refactors.

### Resolving conflicts

Start from upstream's version of the code and apply the stack commit's intent to it:

- Where upstream now solves a problem a stack commit solves, drop that part of the commit rather
  than merge two fixes. This includes code that applied cleanly: an upstream test that fails
  against the stack can be the only sign.
- Where upstream moved the code, move the fork change with it. For example, v0.1.8 moved internal
  command dispatch from `bin.ts` to `binMain.ts`.
- Where upstream removed what a fork change extends, drop that part, and update the commit's spec
  if a requirement no longer applies.
- Take upstream's side of a generated file, such as `agentContextBudget.json`, then update it from
  the test that checks it.
- When both sides changed a test's expectations, run the test. Keep the value that the merged
  behavior produces only when you can say why it is right.

Fork migrations live in `ForkMigrations/` and use the `fork_sql_migrations` ledger.
Upstream migrations live in `Migrations/` and use the independent `effect_sql_migrations` ledger.

A clean rebase can still break, for example when upstream adds an interface member or a lint rule.
The per-commit typecheck and `check:changed` find these. Fix each one in the commit that owns the
code.

## Acceptance before a release

- `check:changed` against the base tag passes, including browser tests.
- `node apps/server/scripts/responsiveness-e2e.ts --repos 40` shows no
  multi-second probe stalls.

## Releasing

Tag the branch tip `v<upstream version>-t3custom.<n>`, for example `v0.1.7-t3custom.1`, and push
that one tag. [The fork workflow](../../.github/workflows/fork.yml) checks it and publishes the
Linux x64 CLI archive, Linux x64 Desktop AppImage and `.deb`, Android `arm64-v8a` APK, and a
unified `SHA256SUMS` to this repository's latest GitHub Release. Push tags one at a time because
an upstream prerelease tag can also match the workflow. Use the workflow's manual dispatch to
build selected packages and download them as workflow artifacts.

Both runner variables default to `ubuntu-24.04`. To enable Blacksmith runners and Sticky Disk
caching, set `FORK_RUNNER_LINUX` to `blacksmith-8vcpu-ubuntu-2404` and `FORK_RUNNER_ANDROID`
to `blacksmith-32vcpu-ubuntu-2404` or `blacksmith-8vcpu-ubuntu-2404`.

The Android job builds the `preview` variant, `com.t3tools.t3code.preview`, so the APK installs as
T3 Code Preview beside T3 Code from Google Play. Android refuses to update an installed app with an
APK signed by another key, so keep signing with the same one.

To sign the Android APK, set all four repository secrets together.

- `FORK_ANDROID_KEYSTORE_BASE64`
- `FORK_ANDROID_KEYSTORE_PASSWORD`
- `FORK_ANDROID_KEY_ALIAS`
- `FORK_ANDROID_KEY_PASSWORD`

With all four unset, the workflow uploads an `-unsigned.apk` that requires signing before
installation. With only some set, the Android job fails.

The build sets `T3CODE_RELEASE_REPOSITORY` to this repository, so a runtime installed from these
releases updates from them too: `t3 update` installs the newest one, and `t3 update <version>` a
specific one. A new machine installs with:

```sh
curl -fsSL https://raw.githubusercontent.com/<owner>/t3code/<tag>/scripts/install.sh |
  T3CODE_REPOSITORY=<owner>/t3code T3CODE_VERSION=<version> sh
```

The same workflow runs `vp run check:changed` against the upstream base tag on every push to a
`fork/**` branch. Upstream's other workflows expect upstream's runners and secrets. Disable them in
the fork's Actions settings and keep only Fork enabled.
