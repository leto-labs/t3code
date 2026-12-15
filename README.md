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

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, T3 Code can control it.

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

Features and fixes maintained on top of upstream `v0.1.16` (`19` commits):

| #   | Commit                                                                                               | Summary                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | [`e264c3b46d5`](https://github.com/leto-labs/t3code/commit/e264c3b46d549b55f50cc01a46b68dbbf9ce3bc9) | docs(fork): document commit stack, rebase workflow, and AGENTS guidance                                                     |
| 2   | [`03d147542a3`](https://github.com/leto-labs/t3code/commit/03d147542a33e235f0d0e4828edde11b4559b9fe) | ci(fork): add fork release workflow, self-updater, and local test harnesses                                                 |
| 3   | [`eef2d9b6044`](https://github.com/leto-labs/t3code/commit/eef2d9b60442f2c4de1e8f00d6ffc6975988a7f0) | feat(persistence): add fork_sql_migrations ledger, message/run origins, and turn-item index                                 |
| 4   | [`f7099dc30f6`](https://github.com/leto-labs/t3code/commit/f7099dc30f690aa19f52638d9834b7a32e11b460) | perf(server): tune SQLite caches, bounded snapshots, and optional PR refresh disable                                        |
| 5   | [`30423d47f12`](https://github.com/leto-labs/t3code/commit/30423d47f12420bfd86ff8ff38a4a3d1b2bba623) | fix(server): harden run scheduling, shutdown recovery, OOM policy, and run state logging                                    |
| 6   | [`b43530a46c3`](https://github.com/leto-labs/t3code/commit/b43530a46c3506246a2da396f417cfb00a4f300e) | feat(codex): add Codex Auto pool, shadow-home isolation, and server recovery                                                |
| 7   | [`830b74f6909`](https://github.com/leto-labs/t3code/commit/830b74f690909e82600ff409f1a168214ae3f89c) | feat(claude): add Claude Auto pool, account lifecycle, and resumed token cache split                                        |
| 8   | [`348280972f6`](https://github.com/leto-labs/t3code/commit/348280972f6c15072ab1a0e8500f77b992e93aba) | feat(pools): add shared Auto pool quota/restart resilience and routing hints                                                |
| 9   | [`a2176e9d279`](https://github.com/leto-labs/t3code/commit/a2176e9d279c299cdbe0de08d2d5609416a966eb) | feat(worktrees): add existing-worktree handoff, tracked-remote preference, and branchRename serialization                   |
| 10  | [`581685d2d15`](https://github.com/leto-labs/t3code/commit/581685d2d15956389cd8d96bed385c5059f04a18) | feat(worktrees): add onSettle.removePaths and local/epic-merged worktree cleanup                                            |
| 11  | [`a92421526ef`](https://github.com/leto-labs/t3code/commit/a92421526ef533679e81501f8392cc83ab03a1c1) | fix(acp): harden Antigravity schedule detachment, carryover subagents, and yielded-command bounds                           |
| 12  | [`3dc16ea6871`](https://github.com/leto-labs/t3code/commit/3dc16ea6871c8b594e225041acc60d69829467d5) | feat(orchestration): harden remote/linked delegations, child question/approval wakeups, and follow-up settlement            |
| 13  | [`90a048328b7`](https://github.com/leto-labs/t3code/commit/90a048328b7246b8d4f2e8be022869741feeda3b) | feat(orchestration): add bead/dispatch metadata, monotonic exit fence, and authorized thread sealing                        |
| 14  | [`fa351f8a21a`](https://github.com/leto-labs/t3code/commit/fa351f8a21a823a0cfc83d5d353d679f9c511144) | feat(telemetry): add turn timing/wait buckets, passive linked host metrics, turn projections, and native subagent telemetry |
| 15  | [`4418f50b094`](https://github.com/leto-labs/t3code/commit/4418f50b094bc1013608ca1d2c710e0d2c4d8f9a) | fix(mcp): tighten thread-link formatting and remote-only issue links                                                        |
| 16  | [`20902f6b63c`](https://github.com/leto-labs/t3code/commit/20902f6b63c0ff5d01953315c0cfa8c82155e38d) | feat(cli): add headless MCP client auth issuance (t3 auth mcp-client issue)                                                 |
| 17  | [`39142ec27c6`](https://github.com/leto-labs/t3code/commit/39142ec27c69d0a32b36adfde585c15678a4e300) | feat(managed-launch): add v1 signed launch contracts, admission, identity assertion, pool routing, and parentTitle          |
| 18  | [`ab9090c2987`](https://github.com/leto-labs/t3code/commit/ab9090c29875a1615064a1991ea5fa23c6556f32) | feat(client): add connection diagnostics and resilient pending sends / queued questions                                     |
| 19  | [`b2ef1bfa564`](https://github.com/leto-labs/t3code/commit/b2ef1bfa5644a9636e0a92d80d9db1ad888b9f33) | feat(ui): render 2-level collapsible orchestrator->epic->worker sidebar hierarchy                                           |

<!-- fork-features:end -->
