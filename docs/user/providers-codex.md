# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or select Codex in **Settings → Providers** and choose **Sign in**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Choose **Use API key** instead of **Sign in** and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, set **Command** or **Config folder** in a Codex provider's settings. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Use multiple accounts

Configure multiple CLI logins with an **account folder** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.
- Writer locks must be shared with the session history: a private `thread-writer-locks` directory in an account folder is a conflict. Do not delete lock directories while a Codex harness is running.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

## Connect a ChatGPT account

T3 Code can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **ChatGPT account**. On mobile, choose **ChatGPT** in **Add provider**. Connections you made earlier keep working as before.

- **Usage limits**: T3 Code cannot show 5-hour and weekly limits for this connection. **Manage usage** opens shared usage and credits in ChatGPT. Use a Codex CLI subscription sign-in to see limits in T3 Code.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Signing out stops running threads while preserving history.

## Codex Auto

Codex Auto chooses among an explicit set of existing Codex subscription accounts.
Select it from the normal model picker on web, desktop, or mobile. New delegated
tasks choose accounts independently. Existing conversations keep their account,
including after a server restart, until its allowance is exhausted or drops below
5% of its weekly window while another account has more.

New threads go to the account whose weekly window resets first, because allowance
left at a reset is lost. An account already running three turns is skipped for new
threads while another account has room. To change that limit, set
`autoPoolMaxRunningTurns` in the pool's `config` in `settings.json`.

In **Settings → Providers → Add provider**, choose **Codex Auto**, then select
which existing Codex accounts it may use. An empty pool stays unavailable in the
composer. Edit its account list, model visibility, and favorites from the same
provider card. You can leave higher allowance accounts out to reserve them for
UltraFast.

All members must use the default `~/.codex` session home; each account can have
its own shadow authentication home. A selected member becomes **pool-only**:
it stays enabled for Auto but disappears from direct agent/MCP provider access
and from this fork's direct composer. Disable or delete the pool to stop using it, or
choose a non-member Codex account for a thread. Official T3 Code apps connected
to this server still list pool-only accounts natively in Usage Limits, `/usage-limits`,
Settings, and the model picker (pick Codex Auto for threads, because a pool-only account refuses direct
threads; Thread Details limits on Codex Auto threads require this fork's web app). Manage
pool membership on this fork's web app.

The picker offers only models and options supported by every configured member.
For example, a pool containing an account without UltraFast never offers
UltraFast, even when that account has run out of allowance. Auto routes only by
subscription usage windows; an account with an exhausted window is skipped even
when it has paid credits. If every account's usage refresh fails at once, Auto
uses the last reported windows, and Codex validates the account's allowance
before inference.

On a confirmed quota failure, Auto resumes the same native conversation on
another eligible account without resending the original request. It keeps goal
budgets and task ownership. Pending live questions or unfinished tool work hold
the conversation for recovery instead of switching processes. If every account
is exhausted, the thread reports available reset information and waits; Auto
never buys or redeems credits. Enable **Auto-resume limited threads** to resume
at the earliest reported reset when every eligible account is exhausted.

Agents can call the read-only `provider_usage_limits` tool to inspect per-account
windows, remaining percentages, reset times, freshness, and unavailable status.
Use `refresh: true` to request updated snapshots. A percentage describes that
account's allowance; it is not an absolute token budget. Codex Auto appears as one
entry: available while any member has allowance, with each window showing the best
member's remaining percentage and the soonest reset, plus a per-account breakdown.
Agents cannot target a member account directly; they use Codex Auto instead.

## Keep working toward a goal

Send `/goal` followed by an objective, such as `/goal Implement and validate the
remaining integration tasks`. Codex can continue across turns and delegate work
until it completes the goal or needs your input. This works with a regular Codex
account and with Codex Auto. Send `/goal` alone to check its status, `/goal pause`
to pause, or `/goal resume` to continue. Stop also pauses the goal.

With **Auto-resume limited threads** enabled, a goal stopped by exhausted
allowance resumes at the reported reset. It does not reactivate a goal you paused.

## Temporary model capacity

When OpenAI reports that the selected model is temporarily at capacity, T3 Code
waits and retries the same conversation, model, and account up to five times.
Delays increase from 30 seconds to at most two minutes; after the fifth retry the
turn reports the capacity error. Stop cancels the pending retry; messages sent
during the wait are included when work continues. Codex Auto does not switch
accounts for this error, because changing accounts does not resolve model capacity.

## Features and options

- Choose **Persistent** under **Reasoning** in the model picker to let Codex work longer on a task. This can use up your limits faster. Choose another level to turn it off. Only models and accounts that offer Persistent show it.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- To generate audio, type `$sound` in a Codex thread, select **Sound**, and describe the clip. Try “Make a five-second stereo loop of rain falling on a tent.” T3 Code saves the WAV in the thread. Open it to play or download it. The Sound plugin must be installed and enabled for the Codex account on that environment.
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment. Choose **Resume at reset**, or enable **Auto-resume limited threads** to schedule recovery by default.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
