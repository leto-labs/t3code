<p align="center">
  <a href="https://t3.codes">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code logo" />
  </a>
</p>

<h1 align="center">T3 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://t3.codes/download"><strong>Download</strong></a> ·
  <a href="https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824">iOS</a> ·
  <a href="https://play.google.com/store/apps/details?id=com.t3tools.t3code">Android</a> ·
  <a href="https://app.t3.codes">Web</a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, T3 Code can control it.

## What you get

- **Your subscriptions.** T3 Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

### Desktop app

[Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux. You can also use a package manager:

| Platform       | Command                                                              |
| -------------- | -------------------------------------------------------------------- |
| macOS          | `brew install --cask t3-code`                                        |
| Windows        | `winget install T3Tools.T3Code` or `scoop install extras/t3code`     |
| Arch Linux     | `yay -S t3code-bin`                                                  |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`         |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/pingdotgg/t3code/releases) |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://t3.codes/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://t3.codes/install.ps1 | iex
```

To try it once without an install, run `npx t3@latest`.

### Phone

Get the app from the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code). Then follow [remote access](./docs/user/remote-access.md) to connect it to your computer.

### Sign in to an agent

T3 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install T3 Code](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS.

## "Wait, what are you selling me?"

Nothing. We built T3 Code because we wanted the best possible development experience with agents. We were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met our bar.

We wanted something performant, remote-ready, and truly open. If we ever go the wrong direction, we want you to have everything you need to fork the source code and build the tool that you want, under your own name and branding.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.

<!-- fork-features:start -->

## Fork additions

Features and fixes maintained on top of upstream `v0.1.18` (`30` commits):

| #   | Commit                                                                                               | Summary                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | [`21e5690b1fc`](https://github.com/leto-labs/t3code/commit/21e5690b1fca027db2d1307a9683ad8e90161f24) | docs(fork): document commit stack, rebase workflow, and AGENTS guidance                                                     |
| 2   | [`8226eb36929`](https://github.com/leto-labs/t3code/commit/8226eb36929560dda8cf2165fc5a00d7efc17a6a) | ci(fork): add fork release workflow, self-updater, and local test harnesses                                                 |
| 3   | [`9b7cbbc646b`](https://github.com/leto-labs/t3code/commit/9b7cbbc646be304eb385cd38509c7841af88535b) | feat(persistence): add fork_sql_migrations ledger, message/run origins, and turn-item index                                 |
| 4   | [`a63d1f3ab54`](https://github.com/leto-labs/t3code/commit/a63d1f3ab54561448e1d7e9d995be940701ff7d8) | perf(server): tune SQLite caches, bounded snapshots, and optional PR refresh disable                                        |
| 5   | [`87e0b3f765e`](https://github.com/leto-labs/t3code/commit/87e0b3f765e33af54787fb3ff4634fbcf21b4301) | fix(server): harden run scheduling, shutdown recovery, OOM policy, and run state logging                                    |
| 6   | [`b028ba0ce9d`](https://github.com/leto-labs/t3code/commit/b028ba0ce9de5f94fa065590e3cb59ef9490686c) | feat(codex): add Codex Auto pool, shadow-home isolation, and server recovery                                                |
| 7   | [`817c106a10b`](https://github.com/leto-labs/t3code/commit/817c106a10b5d7a686a34f1d386de111875f73e4) | feat(claude): add Claude Auto pool, account lifecycle, and resumed token cache split                                        |
| 8   | [`10732ffc2bf`](https://github.com/leto-labs/t3code/commit/10732ffc2bfd42e6437fcad51ff5d138100b4ea3) | feat(pools): add shared Auto pool quota/restart resilience and routing hints                                                |
| 9   | [`7d377f654c5`](https://github.com/leto-labs/t3code/commit/7d377f654c585a40c04bf12705fd3e91729003be) | feat(worktrees): add existing-worktree handoff, tracked-remote preference, and branchRename serialization                   |
| 10  | [`cfcb521d862`](https://github.com/leto-labs/t3code/commit/cfcb521d8625b98a71db8e2301c222d8461b8275) | feat(worktrees): clean up locally merged and epic-merged worktrees                                                          |
| 11  | [`da751613c7e`](https://github.com/leto-labs/t3code/commit/da751613c7e8d9a6244ada5a51e4cc6eeaccc5df) | fix(acp): harden Antigravity schedule detachment, carryover subagents, and yielded-command bounds                           |
| 12  | [`bf8b1b1c178`](https://github.com/leto-labs/t3code/commit/bf8b1b1c17817ca52392b23606eff1d3305d8e9b) | feat(orchestration): harden remote/linked delegations, child question/approval wakeups, and follow-up settlement            |
| 13  | [`43af1f032dc`](https://github.com/leto-labs/t3code/commit/43af1f032dcd78ef2b9cfc001d2fc71442a0806e) | feat(orchestration): add bead/dispatch metadata, monotonic exit fence, and authorized thread sealing                        |
| 14  | [`904c71b3b08`](https://github.com/leto-labs/t3code/commit/904c71b3b083335f1d0c44512a7ac092d2e3497f) | feat(telemetry): add turn timing/wait buckets, passive linked host metrics, turn projections, and native subagent telemetry |
| 15  | [`af2de5312d2`](https://github.com/leto-labs/t3code/commit/af2de5312d22de90fa70fc7b00e2f4a82d2430fa) | fix(mcp): tighten thread-link formatting and remote-only issue links                                                        |
| 16  | [`7c22a5ef26f`](https://github.com/leto-labs/t3code/commit/7c22a5ef26f65a30a4d28fb0a22e1bf721248fb3) | feat(cli): add headless MCP client auth issuance (t3 auth mcp-client issue)                                                 |
| 17  | [`e778f5e5fa2`](https://github.com/leto-labs/t3code/commit/e778f5e5fa2c93b98fd4190fb6d1dba774890d42) | feat(managed-launch): add v1 signed launch contracts, admission, identity assertion, pool routing, and parentTitle          |
| 18  | [`c18fafbff74`](https://github.com/leto-labs/t3code/commit/c18fafbff7445346bcea1881b4ce81ddf9c15ae0) | feat(client): add connection diagnostics and resilient pending sends / queued questions                                     |
| 19  | [`b5e9ad083c2`](https://github.com/leto-labs/t3code/commit/b5e9ad083c270aed1da8f6852bc1063d2f112fac) | fix(codex): propagate claim credentials and identity assertions to shell env                                                |
| 20  | [`efe779157fd`](https://github.com/leto-labs/t3code/commit/efe779157fd67d34689bffd9ad1d2a9b6a568ad9) | feat(managed-launch): add v1 managed review launch receiver, read-only profile, and review MCP toolkit                      |
| 21  | [`13243082dc1`](https://github.com/leto-labs/t3code/commit/13243082dc11b7eb879d6e27f5113b666e50c4bc) | fix(managed-launch): conditionally seal and reclaim settled or archived managed threads on admission                        |
| 22  | [`a5f6cfe2dd7`](https://github.com/leto-labs/t3code/commit/a5f6cfe2dd7bc8c542f2a43e83385323a5148006) | fix(provider): show Auto pool usage limits and CLI update advisories                                                        |
| 23  | [`8c3c17dc282`](https://github.com/leto-labs/t3code/commit/8c3c17dc282ddfd76d308b2cde5488aec336ad81) | fix(server): expose native Auto pool accounts to all clients and sync 5.6 manifest                                          |
| 24  | [`3d2f8c5443d`](https://github.com/leto-labs/t3code/commit/3d2f8c5443d5279a0587270edce675299220d604) | fix(threads): keep orphan remote delegates out of top-level sidebar and shell snapshots                                     |
| 25  | [`f8f2c338724`](https://github.com/leto-labs/t3code/commit/f8f2c338724ab5e9f767ee41dbc78ce7304188d9) | fix(server): clear orphaned waiting nodes on run end and recovery so delegation fences never stall                          |
| 26  | [`ef0eebd7afd`](https://github.com/leto-labs/t3code/commit/ef0eebd7afdfb51c5cdc5967a937921f79b19497) | fix(codex): approve managed review MCP tools by name under read-only profile                                                |
| 27  | [`2bb8d5d8660`](https://github.com/leto-labs/t3code/commit/2bb8d5d86609d8775a33b6698b0565f26e1e1b6e) | perf(speech): cache cloud Read Aloud catalogs for ten minutes on server and client                                          |
| 28  | [`cc95aeafea9`](https://github.com/leto-labs/t3code/commit/cc95aeafea96669efef7e4e0ef348bb252974db5) | fix(speech): cap multi-chunk synthesis to two concurrent open HTTP streams                                                  |
| 29  | [`a0535b05d72`](https://github.com/leto-labs/t3code/commit/a0535b05d72a7d5741fbd2dc967803983e12dd21) | feat(managed-launch): support parent lineage on reviews                                                                     |
| 30  | [`f33807cb3df`](https://github.com/leto-labs/t3code/commit/f33807cb3dff5ae712f701a0f30e8a3d6246c585) | feat(managed-launch): advertise managed_launch_review_parent capability                                                     |

<!-- fork-features:end -->
