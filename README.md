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

Features and fixes maintained on top of upstream `v0.1.17` (`18` commits):

| #   | Commit                                                                                               | Summary                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1   | [`55d2e9dcf9e`](https://github.com/leto-labs/t3code/commit/55d2e9dcf9e9a3c695e81988b882508a0d812af8) | docs(fork): document commit stack, rebase workflow, and AGENTS guidance                                                     |
| 2   | [`44dca4baf04`](https://github.com/leto-labs/t3code/commit/44dca4baf0420f7d8bff9845c43c6ae73df56493) | ci(fork): add fork release workflow, self-updater, and local test harnesses                                                 |
| 3   | [`f8a2388b972`](https://github.com/leto-labs/t3code/commit/f8a2388b9720306b8521523b6e2caf4468a6cfb7) | feat(persistence): add fork_sql_migrations ledger, message/run origins, and turn-item index                                 |
| 4   | [`57440aedb77`](https://github.com/leto-labs/t3code/commit/57440aedb7737a468edb56549a0fdb4e48b64acf) | perf(server): tune SQLite caches, bounded snapshots, and optional PR refresh disable                                        |
| 5   | [`be77f83bdf1`](https://github.com/leto-labs/t3code/commit/be77f83bdf16365a4f54ac8b7c26340db683b42e) | fix(server): harden run scheduling, shutdown recovery, OOM policy, and run state logging                                    |
| 6   | [`a31868842e8`](https://github.com/leto-labs/t3code/commit/a31868842e80c9bc4eea266d9c273e814242edd2) | feat(codex): add Codex Auto pool, shadow-home isolation, and server recovery                                                |
| 7   | [`f88802669e9`](https://github.com/leto-labs/t3code/commit/f88802669e915e3f0cc02f2e104fa54bf0745785) | feat(claude): add Claude Auto pool, account lifecycle, and resumed token cache split                                        |
| 8   | [`2e1336f4765`](https://github.com/leto-labs/t3code/commit/2e1336f4765093d0a3c32948f202296eee741c08) | feat(pools): add shared Auto pool quota/restart resilience and routing hints                                                |
| 9   | [`b396bc3f832`](https://github.com/leto-labs/t3code/commit/b396bc3f8326827edd303e6083e742f8e8399015) | feat(worktrees): add existing-worktree handoff, tracked-remote preference, and branchRename serialization                   |
| 10  | [`3980dbfd9ff`](https://github.com/leto-labs/t3code/commit/3980dbfd9ff53453ffd2eab02e37cd924def5b8a) | feat(worktrees): clean up locally merged and epic-merged worktrees                                                          |
| 11  | [`b2f2c062e36`](https://github.com/leto-labs/t3code/commit/b2f2c062e36fe7ebbe7ac82c7c82d2849c277438) | fix(acp): harden Antigravity schedule detachment, carryover subagents, and yielded-command bounds                           |
| 12  | [`a982fad1f94`](https://github.com/leto-labs/t3code/commit/a982fad1f94e0773934bb16fe312288e84190a5a) | feat(orchestration): harden remote/linked delegations, child question/approval wakeups, and follow-up settlement            |
| 13  | [`f3406fd82a0`](https://github.com/leto-labs/t3code/commit/f3406fd82a01d143e42286871a29f52b3c90cb2f) | feat(orchestration): add bead/dispatch metadata, monotonic exit fence, and authorized thread sealing                        |
| 14  | [`d496e0df707`](https://github.com/leto-labs/t3code/commit/d496e0df707ddc39686f1b454a31402762f4e71a) | feat(telemetry): add turn timing/wait buckets, passive linked host metrics, turn projections, and native subagent telemetry |
| 15  | [`dd4e34c2378`](https://github.com/leto-labs/t3code/commit/dd4e34c237829423694350fdb83323bf881d5611) | fix(mcp): tighten thread-link formatting and remote-only issue links                                                        |
| 16  | [`5036e2868e7`](https://github.com/leto-labs/t3code/commit/5036e2868e7aca63675a4d854e195b7b37112e9f) | feat(cli): add headless MCP client auth issuance (t3 auth mcp-client issue)                                                 |
| 17  | [`f5338e42be1`](https://github.com/leto-labs/t3code/commit/f5338e42be116f41f4c6f2afc54e1287ae65427d) | feat(managed-launch): add v1 signed launch contracts, admission, identity assertion, pool routing, and parentTitle          |
| 18  | [`2a6b5a7fdd2`](https://github.com/leto-labs/t3code/commit/2a6b5a7fdd25c8f06438d40b5b58c0811c39dbf0) | feat(client): add connection diagnostics and resilient pending sends / queued questions                                     |

<!-- fork-features:end -->
