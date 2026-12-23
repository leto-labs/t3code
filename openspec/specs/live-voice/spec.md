# Live voice

## Purpose

Live voice adds a Codex realtime conversation to the same canonical T3 thread.
The browser owns the low-latency media path while T3 remains authoritative for
thread identity, signaling, transcripts, handoffs, and check-ins.

## Requirements

### Requirement: one canonical thread

Starting voice MUST use the selected T3 thread. On a new draft, T3 MUST create
the thread through the same launch path as the first text send, including
workspace, worktree, and setup preparation, without a placeholder text turn.

#### Scenario: voice starts on a draft

- **WHEN** the user starts voice on a draft in New worktree mode
- **THEN** T3 launches the thread with its worktree and setup
- **AND** negotiates the call without sending a message

### Requirement: server-owned sessions

The server MUST keep one call per thread for its own lifetime, independent of
client connections, and MUST keep the provider session and native thread loaded
while a call is live. A stale native thread MUST be recreated before retrying.

#### Scenario: client reconnects

- **WHEN** the T3 connection drops and returns during a call
- **THEN** the client receives a snapshot of live calls and undelivered handoff results
- **AND** the call continues without renegotiating media

### Requirement: startup context

A call MUST start with the thread's most recent settled conversation, oldest
first: the prompts and final answer of each completed turn, and voice transcripts,
since the latest cleared context. A turn that did not complete or was undone MUST
NOT be included, nor a prompt its turn did not take, the hidden copy of a handoff
request, or any other message without a turn. The provider MUST NOT add history
of its own.

#### Scenario: voice starts on a thread with history

- **WHEN** the user starts a call on a thread that already has completed turns
- **THEN** the call begins knowing the latest prompts and answers in order

#### Scenario: a prompt is queued when the call starts

- **WHEN** a queued prompt is edited before or while a call starts
- **THEN** the call does not hear the prompt until its turn completes
- **AND** hears it as edited

#### Scenario: a turn refused a prompt before the call

- **WHEN** the provider refused a message typed into a turn that then completed
- **THEN** the call starts with that turn's own prompt and answer only

#### Scenario: a prompt leaves its turn while the call starts

- **WHEN** a turn declines a typed message while the call is reading the thread
- **THEN** the call does not start with that prompt
- **AND** hears it with its answer once its own turn completes

#### Scenario: a prompt was refused long before the call

- **WHEN** a disabled provider meant a refused prompt was never sent again, and
  the record of its delivery has since been cleaned up
- **THEN** the call still starts without that prompt, and the refusal does not
  hold up removing the thread's worktree

### Requirement: startup context limits

The startup context MUST stay below the provider's item and token limits: older
messages are dropped first and one long message is shortened without splitting a
character. When the provider refuses the context, in its response or in a later
error, T3 MUST start the call once more without it.

#### Scenario: the provider refuses the context

- **WHEN** Codex rejects a start because of its initial items
- **THEN** T3 retries once without them
- **AND** the call connects

### Requirement: exclusive focus with real hold

Several calls MAY stay connected, but at most one per environment has the
microphone and speaker. Focusing or starting another call MUST hold the previous
one. Hold MUST keep the transport connected, mute both directions, and record
remote audio into a bounded buffer that resume replays before going live. When
recording is unavailable, hold MUST still mute and report that nothing will be
replayed. Environments MUST NOT affect each other.

#### Scenario: a held call answers

- **WHEN** a held call's remote side speaks
- **THEN** the client shows a waiting response
- **AND** resume plays the recording, then the live stream

### Requirement: transcripts

Partial phrases MUST be shown live and never persisted. Finished phrases MUST be
persisted as runless thread rows, each with its own id, without starting a turn,
and MUST be carried into the context handoff of a later provider switch.

#### Scenario: a phrase finishes

- **WHEN** the user finishes a spoken phrase during a call
- **THEN** the phrase is saved as its own thread row without starting a turn
- **AND** a later provider switch carries it in the handoff context

### Requirement: handoffs

A handoff MUST run as one normal run on the thread using the run settings the
client last configured: provider, model, options, permissions, and interaction
mode. The settings MUST be snapshotted when the handoff starts and MUST change
without restarting media. The run's copy of the spoken request MUST be hidden.
Handoff results MUST be published once to the owning client, which forwards them
to the call even while it is held.

#### Scenario: a handoff finishes while the call is held

- **WHEN** a handoff run ends while its call is on hold
- **THEN** the result is delivered to the owning client once
- **AND** the client forwards it to the held call

### Requirement: handoff results follow the request

A handoff MUST return the final answer of the turn that read the request, and
never the answer of a turn that only received it. A request that steers a running
turn moves to a turn of its own when the running one declines it or ends without
reading it, and the handoff MUST then return that turn's answer. A request that
no turn will read MUST be reported as unread without waiting for the turn it was
sent to.

#### Scenario: a running turn does not take the request

- **WHEN** a spoken request steers a typed turn that ends without reading it
- **THEN** the handoff returns the answer of the turn that later runs the request
- **AND** the typed turn's answer reaches the call as that turn's own

#### Scenario: the request cannot be delivered

- **WHEN** the running turn drops the request, or the provider keeps refusing it
- **THEN** the call hears that T3 did not get to it while that turn still runs

### Requirement: each answer is given once

An answer MUST reach a call once, whether as a handoff's result or as part of a
typed turn. When a request is confirmed only after its turn was shared as a typed
one, the handoff MUST wait for that share to settle, and then say that the answer
is already in the conversation instead of repeating it. An answer the provider did
not confirm taking was not given, so the handoff MUST return it in full.

#### Scenario: a request is confirmed late

- **WHEN** a turn is shared because its steer had not settled in time, and the
  provider then confirms that the turn read the spoken request
- **THEN** the handoff refers to the answer without repeating it

#### Scenario: the provider refuses the shared turn

- **WHEN** a handoff is ready while its turn is still being shared, and the
  provider then refuses that share or never confirms it
- **THEN** the handoff returns the full answer

### Requirement: final answers

An answer given to a call MUST be a message the provider marked as final, or did
not mark at all. A progress note or partial answer MUST NOT stand in for it. A turn
with no such message has no answer: a handoff says so, and a shared turn carries
only its prompts.

#### Scenario: a turn ends with only progress notes

- **WHEN** a handoff's turn completes without a final answer
- **THEN** the call hears that T3 finished without a summary

### Requirement: check-ins

A finished native subagent MUST be reported to the call once as a check-in. The
server asks the provider to speak it and marks the published check-in as
delivered when the provider took it or may have taken it, such as when it does
not answer in time. The owning client MUST NOT send a delivered check-in again.
No outcome of a delivery ends the call.

#### Scenario: a subagent finishes during a call

- **WHEN** a native subagent finishes while a call is live
- **THEN** the server has the call speak the result
- **AND** the owning client does not send it a second time

### Requirement: check-in fallback

The owning client MUST forward a check-in only when the provider certainly did
not take it: it has no way to speak updates, it rejected the request, or the
request was never sent. The check-in is then published unmarked.

#### Scenario: the provider rejects a check-in

- **WHEN** the provider rejects the request or cannot speak updates
- **THEN** the owning client forwards the check-in

#### Scenario: the outcome is unknown

- **WHEN** the provider does not answer in time, is lost after it was asked, or
  sends an answer that T3 cannot read
- **THEN** the check-in is published as delivered
- **AND** the owning client does not forward it

### Requirement: text while live

Sending text during a call MUST hold the call until that turn has run and ended,
then resume it.

#### Scenario: user types during a call

- **WHEN** the user sends a text message while a call is live
- **THEN** the call is held while that turn runs
- **AND** it resumes when the turn ends

### Requirement: typed turns as call context

When a turn completes during a call, the server MUST give the call its prompts and
final answer in one piece, marked as context that the thread has already handled.
A turn that did not complete, or was undone or cleared by then, MUST NOT be given.
Each message reaches a call at most once. Voice transcripts and handoff requests
and results MUST NOT be given back this way. A steer that never settles MUST NOT
hold back typed turns indefinitely.

#### Scenario: a typed turn completes during a call

- **WHEN** a turn the user typed completes while a call is live
- **THEN** the call knows what was asked and answered

#### Scenario: a handoff joins a typed turn

- **WHEN** a typed turn reads a spoken request that steered it
- **THEN** the call receives the typed prompt as context
- **AND** receives the answer once, as the handoff's result

### Requirement: ending a call

Once a call is being stopped or replaced, the server MUST NOT send the provider
another check-in or typed turn for it.

#### Scenario: work finishes while a call is ending

- **WHEN** a subagent or a typed turn finishes while the provider is ending the call
- **THEN** nothing about it is sent to the provider

### Requirement: recovery

WebSocket or media loss MUST surface a recoverable state. A media connection that
does not recover within a short window MUST end the call so it can be restarted.

#### Scenario: media does not come back

- **WHEN** the media connection drops and does not recover in time
- **THEN** the call ends and shows that it can be restarted
