# Live voice

## Purpose

Live voice adds a Codex realtime conversation to the same canonical T3 thread.
The client, a browser or the Android app, owns the low-latency media path while T3
remains authoritative for thread identity, signaling, transcripts, handoffs, and
check-ins.

## Requirements

### Requirement: one canonical thread

Starting voice MUST use the selected T3 thread. A call MUST be on one thread at a time, and MAY move
to another. On a new draft, T3 MUST create
the thread through the same launch path as the first text send, including
workspace, worktree, and setup preparation, without a placeholder text turn.

#### Scenario: voice starts on a draft

- **WHEN** the user starts voice on a draft in New worktree mode
- **THEN** T3 launches the thread with its worktree and setup
- **AND** negotiates the call without sending a message

### Requirement: the engine a call runs on

A call from web, desktop or Android MUST run on the streaming engine when the environment is set to it
and its server says that it supports it. Any other call MUST run on Codex Live, and so MUST one from an
Android app whose native part cannot stream. A client MUST keep the calls of both engines in one list, with
the same controls, focus, and live phrases. A streaming call needs no Codex account. A dropped call MUST only
be rejoined on the engine it ran on.

#### Scenario: the server cannot stream yet

- **WHEN** the call engine is Streaming and the server does not say that it supports it
- **THEN** the call runs on Codex Live as if nothing had been set

#### Scenario: an Android app older than its JavaScript

- **WHEN** the call engine is Streaming and the app's native part has no audio for it
- **THEN** the call runs on Codex Live, and the app's settings say so

### Requirement: the account a call runs on

A call on Codex Live MUST run on a native Codex account, whatever provider its thread uses. The
server MUST choose the first enabled one of: the account the client names, the one
in settings, a Codex Auto pool, the thread's own, then any other. For a pool it MUST
choose the member the pool's own routing ranks best, or its first enabled member when
none reports allowance. Handoffs MUST still run on the thread's own settings.

#### Scenario: a Claude thread starts a call

- **WHEN** the user starts a Codex Live call on a Claude thread and a Codex Auto pool is set up
- **THEN** the call runs on the pool's best account
- **AND** a handoff from the call runs on Claude

#### Scenario: there is no Codex account

- **WHEN** Codex Live is selected and no Codex account is enabled for the thread's project
- **THEN** the server refuses the call
- **AND** the composer does not offer one

### Requirement: accounts that can take a call

A call MUST NOT use an account that a finished status check found signed out or not
installed. An account that is ready MUST come before one that was not checked yet, within the
same choice. When an account does not open, the server MUST try the next one, and report the
first failure if none opens. When every account in use is signed out, the composer MUST say
so instead of offering a call that cannot start. A pool counts only through its accounts.

#### Scenario: the first account is signed out

- **WHEN** one Codex account is signed out and another is ready
- **THEN** the call runs on the ready one

#### Scenario: a sign-in ended since the last check

- **WHEN** the best account does not open
- **THEN** the call runs on the next one

#### Scenario: every account is signed out

- **WHEN** the only Codex account is signed out
- **THEN** the call button is disabled and says to sign in

### Requirement: a prepared call is checked again

A call that was prepared MUST be checked again when it starts. If calls were turned off, the
server MUST refuse it. If another account is the best choice by now, also by a pool's own
ranking, the call MUST run on that one.

#### Scenario: calls are turned off while one is prepared

- **WHEN** the user turns live voice off after a call was prepared and before it starts
- **THEN** the server refuses to start it

### Requirement: a call beside the thread's agent

Every call MUST have a provider session of its own, even on the thread's account.
That session is turnless, so it MAY use a pool's account directly. It MUST NOT
receive, replace or revoke the credentials the thread's agent uses for T3's tools, and a
server that agent left running MUST NOT keep it open. The call MUST go on when the thread
changes provider.

#### Scenario: a call starts while Claude is working

- **WHEN** a call starts on a thread whose Claude session is open
- **THEN** Claude keeps its access to T3's tools during and after the call
- **AND** the call's Codex session gets no access of its own

#### Scenario: the thread changes provider during a call

- **WHEN** a handoff moves the thread to another provider
- **THEN** the call goes on

#### Scenario: a Realtime handoff starts a native Codex turn

- **WHEN** a turn starts on the call's read-only Codex thread, where approval requests and web search are disabled
- **THEN** T3 immediately requests an interruption without waiting on the notification reader
- **AND** Realtime stays connected and T3 handles the handoff on the coding thread

### Requirement: what the voice model is told

T3 MUST give its instructions to the voice model itself, not to the Codex thread behind it. They MUST
have the voice handle small talk alone and delegate at once whatever needs work, facts, files, tools,
subagents, a change to the Stage, another thread or fresh context, and MUST ask for short spoken
results. T3 MUST ask Codex for no filler speech when it delegates. The Codex thread behind a call MUST be
ephemeral, so the turns T3 interrupts leave no history.

#### Scenario: a call starts

- **WHEN** Codex starts the voice model of a call
- **THEN** it has T3's instructions and delegates without filler
- **AND** the Codex thread behind it is ephemeral

### Requirement: only the user picks the model during a call

While a call is live on a thread, `t3_thread_configure` MUST refuse to change the provider, model or options
of that thread, whoever calls the tool, and MUST say where the user picks them. It MUST still read them, and
change other threads. A pick in the composer MUST NOT pass through this. No other part of a call may take a
spoken request as a change of the model.

#### Scenario: the user asks for another model

- **WHEN** the user says "Switch to Opus" during a call
- **THEN** the thread's agent gets the request like any other, and its tool refuses the change
- **AND** the user hears where to pick the model

#### Scenario: a change was queued before the call

- **WHEN** an agent queued a change for the end of its turn, and a call is on the thread by then
- **THEN** the change is dropped

### Requirement: changing a thread's model with the agent's tool

Outside a call, the thread agent MUST be able to use `t3_thread_configure` to change the provider, model,
reasoning effort or speed tier for subsequent turns. Selections MUST respect project and caller permissions
and the provider's available catalog. An options-only change MUST keep unrelated supported selections. The
result MUST name the resolved selection, and the current turn when the change waits for it to finish.

#### Scenario: the agent changes provider before a turn fails

- **WHEN** a provider switch is queued and another option is requested
- **THEN** reading the configuration shows both pending changes
- **AND** the changes apply once the thread is idle, even if the turn failed or was interrupted

#### Scenario: the provider cannot offer the requested speed

- **WHEN** the agent asks for a tier the model does not advertise
- **THEN** the tool refuses the change and leaves the previous selection in place

#### Scenario: the user changes the model before the turn ends

- **WHEN** a queued agent change would overwrite a newer selection made in the composer
- **THEN** the newer selection wins

### Requirement: a coding agent for calls

Voice settings on web, desktop and Android MUST offer Call coding agent, a model with its options that is
unset by default, that a project can override, and that is not the model a call talks with. When a call
starts on an idle thread, T3 MUST select it there as the composer does, and the calling composer MUST show it.
The thread MUST keep it after the call. Unset, a call MUST NOT change any model.

#### Scenario: a call that does not connect

- **WHEN** a call fails before the server knows that it is connected, which on Codex Live only the user's first words tell
- **THEN** the thread keeps its model

#### Scenario: a call starts on another provider

- **WHEN** a call starts on an idle thread that ran on Codex, and Claude is chosen for calls
- **THEN** the composer shows Claude, and the first spoken request runs on it with the thread's history

#### Scenario: a session is opened ahead

- **WHEN** a Streaming call opens the agent's session before the first question
- **THEN** it opens the one for the chosen model, or none, and never one that the first question cannot use

### Requirement: when a thread gets the coding agent for calls

A spoken request MUST NOT wait for a turn because of the choice: while one runs, it is sent as without it,
to join that turn on its model. When the agent works as the call starts, or the call moves, it MUST go with the
first spoken request that finds the thread idle. Moving to a thread MUST NOT change it. Each thread gets the
choice once per call, also across a reconnect. A model that the user picks there during the call MUST win.

#### Scenario: the composer of the next thread shows a pick that is not saved

- **WHEN** the user picks another provider in a thread's composer, sends nothing, and moves the call there
- **THEN** the spoken requests in that thread run on what the composer shows

#### Scenario: the user asks a thread at work how it is going

- **WHEN** the call moves to a thread whose agent works on another model, and the user asks "How is it going?"
- **THEN** the running turn gets the question at once and goes on, on its own model
- **AND** the first request after that turn runs on the chosen one

#### Scenario: the call moves to a thread and back

- **WHEN** the call moves to another thread and returns before anything was asked there
- **THEN** that thread keeps its model

#### Scenario: the user picks another model

- **WHEN** the user picks a model in the composer during the call and goes on talking
- **THEN** the spoken requests in that thread run on that model until the call ends

#### Scenario: the call reconnects

- **WHEN** a call comes back after a lost connection, and the user had picked another model in the thread
- **THEN** the thread keeps that model

### Requirement: a coding agent that cannot be used

When the chosen provider is off, the model is gone, or it cannot run with the thread's permissions, the call
MUST go on with the thread's own model, and never with another choice, such as the environment's for a project
that has its own. Each such thread MUST show one short notice of it per call.

#### Scenario: the provider was turned off

- **WHEN** a call starts and the provider of the chosen model is turned off
- **THEN** the thread says so once, and spoken requests run on the thread's own model

### Requirement: a rate-limited voice request

When a voice request fails because the text model is rate-limited or out of quota, the call MUST
explain the limit and suggest switching models. The call MUST keep provider error details out of its
spoken reply. It MUST skip the notice when T3 is already recovering the run.

#### Scenario: a gateway reports a rate limit

- **WHEN** a terminal failure item reports a provider HTTP 429 or exhausted token quota
- **THEN** the call says the model reached its rate limit and asks for another one
- **AND** if the call has moved, the notice names the thread whose model hit the limit

### Requirement: settings

Live voice settings MUST sit together in Voice settings: whether calls are on, the
account or pool, the voice its accounts have saved, and the requested model. Calls are on
by default. While they are off, the composer MUST NOT offer them and the server MUST refuse
them. A model MUST be sent to Codex only when one is chosen, so Codex otherwise uses its own.
The setting MUST be named as a request, because Codex does not report the model it serves.

#### Scenario: no model is requested

- **WHEN** a call starts and the requested model setting is empty
- **THEN** the request to Codex names no model

#### Scenario: calls are turned off

- **WHEN** the user turns live voice off
- **THEN** the call button leaves the composer
- **AND** the server refuses to start a call

### Requirement: call engine setting

Voice settings MUST offer a call engine choice with Codex Live as the default. The
experimental Streaming engine MUST use the thread's selected model and require an
ElevenLabs or OpenAI API key in Voice settings. The choice applies to calls from web,
desktop and the Android app.

#### Scenario: a user chooses Streaming

- **WHEN** the user starts a call with Streaming selected and a speech API key configured
- **THEN** spoken requests go to the thread's selected model
- **AND** the call speaks the model's reply as it streams
- **AND** with fast viewport routing on, the call can handle Stage, sidebar and Thread Details changes itself

### Requirement: streaming speech provider

Voice settings MUST offer OpenAI, ElevenLabs, and Automatic for Streaming speech.
The setting is unset by default. A project may override its environment's choice.
Clients MUST show the rows for the selected engine, or both sets for mixed engines.
The mobile app MUST keep the Codex rows while its calls run on Codex Live.
The server MUST send streaming call audio at most about ten seconds ahead of estimated playback while letting text and interruption events pass waiting audio.

#### Scenario: Streaming is selected in settings

- **WHEN** the settings scope uses only Streaming
- **THEN** clients show Streaming speech and Fast viewport routing and hide Account, Account voice, and Requested model
- **AND** a mobile app that cannot stream, or whose server cannot, shows Streaming speech alongside those rows
  and says that its calls use Codex Live

#### Scenario: a call chooses its speech provider

- **WHEN** a Streaming call opens
- **THEN** the call uses the selected provider for transcription and synthesis until it ends
- **AND** Automatic picks by saved key, preferring ElevenLabs when both keys are saved
- **AND** a missing key, rejected key, or exhausted credit or request limit produces an actionable error
- **AND** the call never changes providers on failure or after a settings change
- **AND** rejoining starts a call with the provider selected at the time of rejoin

### Requirement: the language the user speaks

A Streaming call MUST be told the language that the user chose on that device, from web, desktop and
Android, and nothing while that is Automatic, the default. The same choice MUST apply to dictation through an
environment. The call keeps its language until it ends. Android settings MUST say to choose one for a single
language and Automatic for mixing them, and that Codex Live does not use it.

#### Scenario: a language is chosen on the phone

- **WHEN** the user picks Turkish and starts a Streaming call
- **THEN** the call's start names Turkish, and the speech recogniser gets it

#### Scenario: nothing was chosen

- **WHEN** a call starts on a device whose language is Automatic
- **THEN** its start names no language, and the speech recogniser detects it

### Requirement: the account's voice

Codex speaks with the voice saved in the ChatGPT settings of the account a call runs on, and
ignores one named by the client. T3 MUST NOT offer a voice of its own. It MUST show the voice
each account that could take the call has saved, read through that account's own sign-in, and
MUST flag accounts that differ by listing each one with its voice. Those are all the accounts the
server can fall back to, in its order, since a sign-in can end without T3 knowing yet.

#### Scenario: a pool's accounts have different voices

- **WHEN** calls run on a Codex Auto pool whose accounts have different voices saved
- **THEN** the settings say the accounts differ and list each account with its voice

#### Scenario: an account outside the pool has another voice

- **WHEN** a pool's accounts have the same voice and an account outside it has another
- **THEN** the settings say the accounts differ and list that account last

#### Scenario: the account in settings is signed out

- **WHEN** the chosen account is signed out, so calls fall back to a pool
- **THEN** the settings say so and show the voices of the pool's accounts too

### Requirement: reading saved voices

Reading voices MUST NOT hold up the settings page or fail because of one account. An account that
is signed out or out of reach MUST say so, with the last voice T3 read if there is one. Recent
reads MAY be reused until the user asks again.

#### Scenario: an account cannot be reached

- **WHEN** one account of a pool cannot be read
- **THEN** the other accounts still show their voices
- **AND** that account says it could not be checked

### Requirement: the account in use is visible

Once the server has chosen an account for a call, it MUST tell clients which one, also when they
reconnect, and the call's state MUST name it.

#### Scenario: Codex Auto picks an account

- **WHEN** a call starts on a Codex Auto pool
- **THEN** the call's state names the account the pool picked

### Requirement: dictation and Call in the composer

The composer MUST offer Call beside the dictation microphone, as bright as it while both can be used. The
microphone MUST stay bare. On web and desktop, Call MUST be a neutral pill, quieter than Send, with its name,
or without it in a narrow composer. On Android, Call MUST be as bare as the microphone, in the same size and
weight. Either MUST be dimmed only while it cannot be used, and MUST then say why. During a call, dictation
MUST NOT be shown. An empty Send MUST NOT turn into Call.

#### Scenario: a recording runs

- **WHEN** the user dictates or records audio
- **THEN** Call is dimmed and tells the user to finish the recording first

### Requirement: call controls

During a call, web and desktop MUST have one pill with the call's state and all of its controls, and the
composer MUST have none. It MUST NOT offer to hold the call, which only another call does. A held call MUST have
one On hold button that resumes it. Handoffs MUST appear only as the call's state and as the thread's own turns.
The level MUST redraw only when a sample changes it. The Android app has a dock instead, see below.

#### Scenario: a call is held

- **WHEN** the user starts a second call, which holds the first one
- **THEN** On hold is in the place of the first call's state, looks like Muted beside it, and resumes that call
- **AND** there is no separate Resume button, and nothing else in the pill has moved

#### Scenario: a handoff runs

- **WHEN** the call hands work to the thread's agent
- **THEN** the pill says Working, and the call is still live
- **AND** the thread shows the turn that does the work

### Requirement: what a call is doing

Every client MUST show whether a live call is listening, thinking or speaking, and not only by color.
It is speaking while a reply can be heard, which the user talking over it MUST end at once. Otherwise it is
thinking while a request is out and the user is silent. Whenever the client cannot tell, it MUST show
listening. A screen reader MUST NOT read the changes out over the call.

#### Scenario: the user interrupts a reply with a new request

- **WHEN** the call speaks, the user talks over it, and asks for something else
- **THEN** the state goes from Speaking to listening at the voice, then to Working once the request is out

#### Scenario: the user cuts a reply off at once

- **WHEN** the user talks over a reply within a fifth of a second of its first sound
- **THEN** the call never shows Speaking for it

#### Scenario: a reply is muted

- **WHEN** a reply plays on a call whose replies are muted
- **THEN** the call shows Answering, not Speaking

#### Scenario: a request is out

- **WHEN** a handoff runs on Codex Live, or the server took a request on a streaming call and has not
  begun to answer it
- **THEN** the call shows that it thinks

#### Scenario: the words of a reply are ahead of its voice

- **WHEN** all words of a Codex Live reply have arrived and its voice goes on
- **THEN** the call is still speaking

#### Scenario: a streaming turn works between two messages

- **WHEN** a streaming reply has been heard and the agent still works on a request of the call
- **THEN** the call shows that it thinks, until that run ends or waits for the user
- **AND** other work of the thread does not count

#### Scenario: the user types into the run of a spoken request

- **WHEN** the agent has read a typed message that joined the run of a spoken request
- **THEN** the call shows that it listens, since the answer to that is not spoken
- **AND** it still thinks until the agent reads that message

#### Scenario: a streaming reply pauses while the rest of it is written

- **WHEN** what has arrived of a reply was heard and its next audio takes longer than a pause for breath
- **THEN** the call does not show that it speaks until that audio plays

#### Scenario: the browser suspends the audio of a call

- **WHEN** a streaming reply is being heard and the browser suspends audio
- **THEN** the call does not show that it speaks until the audio runs again

#### Scenario: a request is answered without a run

- **WHEN** the server took a request, starts no run for it and says nothing
- **THEN** the call shows that it listens after 10 seconds

#### Scenario: a call is held after an interruption

- **WHEN** the user interrupts a Codex Live reply that never gets its last words, and the call is held and resumed
- **THEN** the call shows that it speaks only once something plays again

### Requirement: the microphone and the agent at a glance

While a call is live, web, desktop and Android MUST always show whether the microphone is on or muted, and
its level while it is on. What the call is doing MUST be shown beside that and never in its place. While the
agent works, it MUST say for how long, since the request, if the server tells. That MUST change at most once
a second. The button that mutes the microphone MUST show both itself, as it does on Android while the controls
are open.

#### Scenario: the agent works for a while

- **WHEN** the user has asked something 12 seconds ago and the agent still works on it
- **THEN** the call says "Working · 12s" beside a live microphone
- **AND** nothing else has moved since it listened

### Requirement: nothing moves with the turns of a call

A thread with a call on this client MUST have one place in the thread list from the start of the call to its
end: the top of the active threads or of its project folder, its place in Pinned, or its place in its group.
The composer MUST NOT offer suggested prompts during a call. The pill MUST have room of its own above the
composer. Its buttons MUST keep their places, and be dimmed while they cannot be used.

#### Scenario: a call's request starts and ends a turn

- **WHEN** the Working section is on and a spoken request starts a turn, which then ends
- **THEN** the thread's row, the composer and End stay where they are

#### Scenario: a call goes through its states

- **WHEN** a call listens, works, speaks, reconnects, is muted, is held and is resumed
- **THEN** the pill keeps its width and none of its buttons moves

#### Scenario: suggestions and a tall message

- **WHEN** the user types "/" during a call, or a long message with pictures in a window that is 360 px high
- **THEN** the pill is above the suggestions, and the composer scrolls under it
- **AND** End can be pressed

### Requirement: hiding the composer during a call

Web and desktop MUST offer to hide the composer while the chat of a call is in view, in the pill, in the
command palette and as a command for a shortcut. The pill then takes the composer's place. What was typed,
attached or queued MUST stay. The composer MUST come back with the end of the call, once the message changes,
and for as long as an approval or a question is open or a queued message is edited.

#### Scenario: more room for the conversation

- **WHEN** the user hides the composer with half a message in it
- **THEN** the chat reaches down to the pill, which offers to show the composer again
- **AND** the half message is there when it is back

#### Scenario: the agent asks something

- **WHEN** the agent asks for an approval while the composer is hidden
- **THEN** the composer is in view until the user has answered, and cannot be hidden meanwhile

#### Scenario: the user just types

- **WHEN** the composer is hidden and the user types a letter outside of any field
- **THEN** the composer is back, with that letter in it and the cursor after it

### Requirement: putting the pill away

Web and desktop MUST offer to put the pill away, in the pill, in the command palette and with a shortcut.
Only a small mark MUST stay in its place, which shows whether the microphone is on or muted, the call is
held or connects. While the mouse is there, and 0.6 seconds longer, the whole pill MUST show. The mark and
the shortcut bring it back for good. It MUST count for this call only, and the keyboard and a screen reader
MUST reach the mark.

#### Scenario: a presentation

- **WHEN** the user puts the pill away over a Stage and points at a line of code
- **THEN** only the mark is on the Stage
- **AND** at the mark, the mouse finds the whole pill, which goes 0.6 seconds after it has left

#### Scenario: a click on the mark

- **WHEN** the call is held, the pill is away, and the user clicks the mark, however fast or slowly
- **THEN** the pill is back for good, and the call is still held
- **AND** a click beside the mark, before the pill shows, reaches what is under it

#### Scenario: the pill is needed

- **WHEN** an approval or a question is open, or the connection is lost, while the pill is away
- **THEN** the pill is there until that is over, and cannot be put away meanwhile

#### Scenario: the call moves, and the next one starts

- **WHEN** a call whose pill is away moves to another thread, ends, and the user starts another one
- **THEN** it stays away through the move, and the next call starts with its pill

### Requirement: Stop during a call

While a call is on, the button that stops the agent's turn MUST look unlike End call, and there MUST be
room for a thumb between the two. Outside a call it keeps its usual look.

#### Scenario: a turn starts under the user's thumb

- **WHEN** a turn starts during a call and Stop takes the place of Send
- **THEN** Stop is neutral, and End is the only red button

#### Scenario: a finger lands beside End

- **WHEN** the user of a touch screen taps the edge of the button before End, or just beside it
- **THEN** that button takes the tap, and End takes none within 22 px of its middle

### Requirement: server-owned sessions

The server MUST allow at most one call per thread across both engines. For Codex Live it MUST
keep the provider session and native thread loaded while the call is live, independent of
client connections. A stale native thread MUST be recreated before retrying.

#### Scenario: client reconnects

- **WHEN** the T3 connection drops and returns during a call
- **THEN** the client receives a snapshot of live calls, unfinished handoffs and undelivered
  handoff results
- **AND** the call continues without renegotiating media

#### Scenario: a different engine starts a call

- **WHEN** a client starts a fresh call on a thread occupied by the other engine
- **THEN** the server ends the existing call before starting the new one

#### Scenario: the thread is occupied when a client rejoins

- **WHEN** a client rejoins an ended call and a different call occupies its latest thread
- **THEN** the server refuses the rejoin and leaves the current call alone
- **AND** if the old call moved, the server checks the destination even when the client names the original thread

#### Scenario: a streaming client's session ends

- **WHEN** the session authorizing a streaming socket is revoked or expires without renewal
- **THEN** the server closes the socket and ends the call

### Requirement: moving a call to another thread

A user MUST be able to move a call on either engine to any unarchived thread of the environment by asking
for it. The call MUST keep its id, media connection and speech provider. The server MUST decide where a
call is and tell clients. The owning client MUST move its indicator and show that thread, or only move the
indicator while the call is held or being ended. Speech MUST be saved in the thread the call is on by then.

#### Scenario: the user switches projects by voice

- **WHEN** the user is on a call on a core thread and says "Switch to the Markets RS thread"
- **THEN** the same call goes on with the Markets RS thread, without a gap in its audio
- **AND** the client shows that thread and its Stage
- **AND** the next request uses the settings of the Markets RS composer if it is open, or the thread's own settings otherwise

#### Scenario: the client was suspended while the call moved

- **WHEN** a client reconnects after its call has moved
- **THEN** it finds the call on its new thread and follows it, rather than reporting a drop

#### Scenario: several calls moved meanwhile

- **WHEN** a client reconnects after one call moved to where another one of its calls had been
- **THEN** it follows both, and ends neither

#### Scenario: the client ends the call before it learns of the move

- **WHEN** a client stops a call by the thread it was on before
- **THEN** the call ends

#### Scenario: the previous thread is archived

- **WHEN** the thread a call has left is settled or archived
- **THEN** the call goes on

### Requirement: a Streaming call tells what the agent is about to do

The prompt of a spoken request MUST ask the agent to say in one short sentence what it is about to do before it
uses tools. A Streaming call MUST speak a run's first message, also if the provider marks it as a progress
note, and MUST NOT speak later progress notes.

#### Scenario: a provider marks its first sentence as progress

- **WHEN** the agent writes "Let me look at the log." and "Now the diff." as progress notes, and then its answer
- **THEN** the call speaks the first note and the answer

### Requirement: a spoken request overtakes waiting answers

Streaming MUST hold new answers while routing final words. When it sends a request to the agent, it MUST
skip earlier answers on that thread still waiting for the server to send their first sound or muted caption.
It MUST tell the agent with that request, keep the full text in chat and let the work and later replies
continue. Acknowledgements, noise, unfinished words and requests handled entirely by the call MUST NOT
discard answers.

#### Scenario: a pause splits a request in two

- **WHEN** the first answer waits while the user finishes and the rest goes to the agent
- **THEN** the call skips the waiting answer and the next introduction and presentation play as usual
- **AND** the agent's prompt says the user missed the earlier answer

#### Scenario: the user only changes the view

- **WHEN** the user says "zoom in" and the call handles it alone
- **THEN** the answer waits for the decision and is still spoken

#### Scenario: work continues

- **WHEN** an introduction is skipped and the same run gives its result later
- **THEN** the result is still spoken, also after a reconnect

### Requirement: a Streaming call says that the agent still works

After about seven seconds in which nobody said anything, a Streaming call MUST say once per request that the
agent still works on it. It MUST NOT do so with muted replies, or while an approval or a question waits for the
user. A held call plays it once the user resumes.

#### Scenario: a long task

- **WHEN** the user asks for a fix and the agent works for ten minutes without a word
- **THEN** the call says "Still working." after seven seconds, and nothing more until the answer

### Requirement: what a Streaming call says unasked gives way

A task's result, and the word that the agent still works, MUST give way to the user's words, a reply and a
presentation until they sound. The result then waits for the next silence, and the other is dropped. Once one
sounds, a reply MUST wait for its end, and an interruption of it MUST NOT take the reply along.

#### Scenario: the answer comes just before a result is heard

- **WHEN** a result is being turned into speech and the answer to the user's request arrives
- **THEN** the call says the answer first and the result afterwards

### Requirement: a Streaming call tells of finished tasks

When a delegated task, a subagent or a launched thread reports back and the agent answers that in a turn of its
own, a Streaming call on that thread MUST say the answer in at most 500 bytes. It MUST wait until nobody talks
and no presentation runs, and MUST say only the latest that waits. It MUST NOT say answers to typed messages.

#### Scenario: two reviews finish during a reply

- **WHEN** the agent has reported on two finished reviews while the call was still talking
- **THEN** the call says the second report once it is quiet, and both are in the thread

#### Scenario: a task finishes during long work

- **WHEN** a report waits and the agent has been silent for seven seconds over the user's next request
- **THEN** the call says the report instead of saying that the agent still works

### Requirement: a Streaming call prepares its thread

When a Streaming call starts on a thread or moves to one, the server MUST open its agent's session, load the
conversation and start the agent's process in the background, exactly as the next request would. That request
MUST wait for what is not ready yet instead of doing it again. The server MUST leave alone an agent that has
never run, is at work or was stopped, and MUST NOT start one that could begin work by itself. A failure MUST
stay silent. What no request has used MUST end with the call.

#### Scenario: the first question after a long pause

- **WHEN** the session of a thread's agent has been closed and the user starts a Streaming call there
- **THEN** the first request finds the session open and the conversation loaded

#### Scenario: the user picks other permissions first

- **WHEN** the thread's permissions change after the server has begun to prepare it
- **THEN** the first request runs with the new permissions

#### Scenario: Claude has scheduled a job

- **WHEN** a Claude thread or its folder may hold a scheduled job and a call starts there after a server restart
- **THEN** Claude's process is not started, and nothing runs until the user asks something
- **AND** a process that begins a turn before any request is closed at once

#### Scenario: preparing a thread fails

- **WHEN** the session cannot be opened ahead of a request
- **THEN** the call says nothing about it, and the first request opens its own and reports its own error

### Requirement: what a move of a Streaming call takes along

When a Streaming call moves, everything it says for the thread it leaves MUST stop, also a presentation. What
the user says MUST be handled in the order it was said, each sentence once and on the thread the call is on
when its turn comes.

#### Scenario: the user goes on before the call has moved

- **WHEN** the user says "Switch to Markets RS" and "What are the fees?" before the switch takes effect
- **THEN** the Markets RS thread gets the question
- **AND** the thread the call was on gets it if the switch fails

#### Scenario: the call comes back to a thread that another device has used

- **WHEN** a call on another device ended there and its last requests are still on their way
- **THEN** they arrive before what is said after the return

### Requirement: a turn acts on the call that asked for it

An agent's request to move a call or refresh its context MUST act on the call that asked for the
agent's turn, wherever that call is by then. It MUST NOT act on another call that has started on the
turn's thread since, and MUST be refused when the call that asked has ended or when several calls asked
for the turn. In a turn that no call asked for, it MUST act on a Codex Live call on the turn's thread,
if one exists. A client MUST name its call by id.

#### Scenario: a second call starts on the thread the first one left

- **WHEN** a call has left a thread, its earlier request there asks for another move, and a second call
  is on that thread by then
- **THEN** the first call moves and the second one stays

#### Scenario: the call that asked has ended

- **WHEN** a call ends while its request runs and a new call starts on the thread
- **THEN** the turn can neither move nor refresh the new call, which still says the turn's result

### Requirement: only a listed thread moves a call

Decisions MUST be offered the latest threads that can take a call, about 40 from all projects and always the
latest of each project, which is marked, by title and project. The call's own thread MUST NOT be among them,
but MUST be named, with the same mark, as the one to stay on. A thread MUST be picked with a confidence of
0.7. An answer below 0.25 MUST count as none, so that it costs no agent turn. An agent MUST name a thread by
its id.

#### Scenario: a settled thread has a similar title

- **WHEN** a settled thread is not the one the call was on before
- **THEN** it is not offered, so that it leaves no doubt about the open ones, and only an agent can move there

#### Scenario: the user names the project the call is on

- **WHEN** the user says "Move to Markets RS" on a thread of that project
- **THEN** Decisions knows which one the call is on, and need not pick another thread of the project

#### Scenario: the thread is not clear

- **WHEN** Decisions is not sure enough of a thread, or names one that was not offered
- **THEN** the call stays, nothing else of the request is done, and the thread's agent gets all of it once

### Requirement: going back to the previous thread

The server MUST remember which thread a call was on before its last move, also when the call drops and is
rejoined. Decisions MUST be offered it as a choice of its own while it can take the call. An agent that names
no thread MUST move the call there.

#### Scenario: the user switches there and back

- **WHEN** the user moves the call to another thread and then says "Alright, switch back"
- **THEN** the same call goes on with the thread it came from

#### Scenario: the previous thread is gone

- **WHEN** the user says "Switch back" after the previous thread was archived
- **THEN** the call and the Stage stay as they are and the agent gets the request

### Requirement: a switch that asks for more

When one request asks for a thread and work, both engines MUST move the call, and then give that thread's
agent the whole request with a note of what is done. What was understood but not done MUST be left to that
agent too. When a switch is refused, the call MUST say why and send no work.

#### Scenario: a thread and work in one sentence

- **WHEN** the user says "Switch to Markets RS and check the fees"
- **THEN** the call says that it is on Markets RS
- **AND** the agent of Markets RS gets all of the sentence and is told to do only the rest

### Requirement: a switch is announced once it is true

The call MUST be told that it switched only while it is on that thread, checked right before it is told.
A confirmation that a newer switch has overtaken MUST be dropped, also when a later call would repeat it. No
other confirmation may read like one: hiding the Stage MUST be confirmed as just that.

#### Scenario: a newer switch comes first

- **WHEN** the call moves on to a third thread before it is told of the second
- **THEN** it is not told that it is on the second, and the agent gets no request about it

#### Scenario: the call cannot move

- **WHEN** the user names a thread that is on a call of its own, or archived by the time the call would move
- **THEN** the call says why, stays, and starts no agent turn

#### Scenario: an agent moves a Streaming call

- **WHEN** the agent moves the call with its tool
- **THEN** the call says what that agent still writes, as it is written, until the call moves again
- **AND** says itself where it is now if the agent's turn completes without a word since the move

### Requirement: a thread that can take the call

The server MUST refuse to move a call to a thread that has a call of its own, or that is archived or
deleted by the time the call would move. Moving a call to one thread twice at once MUST move it once.

#### Scenario: another call is on that thread

- **WHEN** the named thread is on a call on another device
- **THEN** both calls stay as they are

#### Scenario: the same move is asked for twice

- **WHEN** two requests move a call to the same thread at once
- **THEN** it moves once and gets one snapshot

#### Scenario: two calls want to swap threads

- **WHEN** two calls ask for each other's thread at once
- **THEN** both are refused and stay, and neither waits for the other

#### Scenario: a Streaming call ends while it moves

- **WHEN** the user hangs up or the connection drops during a move
- **THEN** the call ends on one of the two threads and holds neither

### Requirement: run settings after a move

When the client learns of a move, it MUST send the run settings shown by the destination's open
composer. A composer kept mounted under Settings counts as open. When no composer is open there,
the destination thread's own settings MUST apply. Composer settings MUST apply only to the thread
where they were picked.

#### Scenario: a call moves where the composer still shows a call that ended

- **WHEN** a call moves onto a thread with an open composer whose previous call ended on the server
- **THEN** the client sends the settings already shown by the composer for the incoming call

#### Scenario: the call moves while settings are picked

- **WHEN** the user picks looser permissions just as the server moves a call to another thread
- **THEN** they do not apply there, and the other thread's open composer or its own settings do
- **AND** the call leaves only once a mode that is being written is in place, and one that is not written by
  then can only make the thread it left stricter

### Requirement: context after a move

When a Codex Live call moves, the server MUST give it a compact snapshot of the new thread: its title and
project, what its agent is doing, its latest settled conversation, and its Stage. The snapshot MUST say
that it replaces what the call knew of earlier threads. It MUST go in pieces of at most 500 bytes that
each say they are only context. The result MUST tell whether the provider took all of it. Typed turns and
check-ins of the thread the call left MUST NOT reach the call anymore.

#### Scenario: a turn completes in the previous thread

- **WHEN** a typed turn completes in a thread the call has left
- **THEN** the call hears nothing about it

### Requirement: work the call left behind

A handoff MUST stay with the thread it was made on, with the settings picked there, also when the call
moves while it runs. Its result MUST reach the call wherever it is by then, and MUST name the thread it
comes from when that is another one, whether the server or the client delivers it.

#### Scenario: the previous thread finishes after the move

- **WHEN** a request handed to one thread completes after the call has moved to another
- **THEN** the call says the result and the title of the thread it is from

### Requirement: work a Streaming call left behind

A Streaming call MUST say the final answer of a turn on a thread it has left once that turn is over, in at
most 500 bytes. It MUST name that thread, also for a failure, a stopped turn, an approval or a question. The
next call on its latest thread MUST say what is still owed on the others. Back on a thread, the call MUST say
its answers as they are written again.

#### Scenario: the user talks over progress to ask for the move

- **WHEN** the user interrupts "I run the tests now" with "Switch to Markets RS" and the tests finish later
- **THEN** the call says their result with the title of the thread it left
- **AND** it repeats no answer that was heard to its end, nor a finished one that the user talked over

#### Scenario: the move itself cuts off an answer

- **WHEN** an answer is playing as an agent moves the call, or as the call moves on once more
- **THEN** the call says it again, until the client confirms that it was heard to its end

#### Scenario: the thread the call left waits for approval

- **WHEN** a turn asks for approval after the call has moved to another thread
- **THEN** the call says which thread needs it

#### Scenario: a thread asks for approval while the call is away

- **WHEN** a call drops, a turn it had asked for starts to wait for approval, and the client rejoins
- **THEN** the rejoined call says once which thread needs it

#### Scenario: the call drops before the other thread is done

- **WHEN** a call moves, drops and is rejoined, and a request on the thread it left completes meanwhile
- **THEN** the rejoined call is on the thread it had moved to and says the answer with the other thread's title

### Requirement: refreshing a call's context

A user MUST be able to have a Codex Live call told anew what its thread is about, by asking for it on the
call. The snapshot MUST be the one a move gives, and MUST say that it replaces what the call knew of the
thread. The audio MUST NOT be interrupted.

#### Scenario: a long call has lost track

- **WHEN** the user says "Refresh context from this thread"
- **THEN** the call gets the thread's latest conversation and Stage while it goes on

#### Scenario: the user refreshes a Streaming call

- **WHEN** a request from the current Streaming call asks for a refresh
- **THEN** the tool succeeds and explains that the thread's own model already has its context

### Requirement: startup context

A call MUST start with the thread's most recent settled conversation, oldest
first: the prompts and final answer of each completed turn, and what was said on
earlier calls, since the latest cleared context. A turn that did not complete or was
undone MUST NOT be included, nor a prompt its turn did not take, or any other message
without a turn. The provider MUST NOT add history of its own.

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

### Requirement: exclusive focus

Several calls MAY stay connected, but at most one per environment has the microphone and
speaker. The call started or focused last MUST keep focus, even while it connects. Starting or
focusing a call MUST hold the previous one. When the focused call fails, ends, or is put on hold,
the next call to finish connecting MUST take focus. Environments MUST NOT affect each other.

#### Scenario: a second call starts

- **WHEN** the user starts a second call before the first one finishes connecting
- **THEN** the second call keeps focus even if the first call connects first
- **AND** the first call stays connected on hold

### Requirement: Hold and Resume

Hold MUST keep the call connected while muting its local microphone and remote audio.
The call MUST stay on hold until the user resumes it. Other audio on the device MUST keep playing.
Resume MUST restore the microphone and the speaker immediately, also when the user had interrupted
the call before the hold. On Codex Live, the client MUST NOT record or replay audio heard on hold.

#### Scenario: a held call answers

- **WHEN** the remote side speaks during a hold and the user resumes
- **THEN** the microphone and the current remote audio are on immediately

### Requirement: holding a streaming call

The client MUST hold a streaming call itself, without telling the server. It MUST turn the microphone off
and send silence in its place, so the call stays connected. It MUST pause the reply being heard and keep
what arrives of it. Resume MUST go on with that reply where it stopped. A presentation then waits at the
step being said, rather than stopping.

#### Scenario: a call is held in the middle of a reply

- **WHEN** a streaming call is held while it talks, and the user resumes it later
- **THEN** the reply goes on from the word it stopped at
- **AND** the server has heard only silence in between

### Requirement: muting only the microphone

Every call MUST offer Mute microphone, to the keyboard and to screen readers too. While muted, the other side
MUST hear silence, and no sound in the room may turn down, pause or interrupt a reply. Replies,
presentations and typed messages go on. Only the user MUST undo it: it stays over a hold, a move to another
thread and a connection that comes back. A new press of Call begins with the microphone on. It MUST be plain
to see, and not only by color.

#### Scenario: the user mutes during a presentation

- **WHEN** the user mutes the microphone during the second of five steps and people in the room talk
- **THEN** all steps are heard to their end, and nothing said in the room reaches the thread

#### Scenario: a muted call is held

- **WHEN** a call whose microphone is muted is held, and the user resumes it
- **THEN** the call can be heard again, and the microphone is still muted

#### Scenario: the user turns the microphone back on

- **WHEN** something was said while the microphone was muted, and a part of it is still in the device, the
  browser or a queue when the user turns it back on
- **THEN** none of it leaves the device, even if the first tenth of a second after that is silent too

#### Scenario: an Android app that is older than its JavaScript

- **WHEN** the native code cannot silence the microphone where it records
- **THEN** the app shows the microphone and does not offer to mute it

### Requirement: the notification of a call on Android

Android's notification of a call MUST show the name of its thread, how long the call has lasted, and whether
the microphone is on or muted, or the call held, connecting or reconnecting. It MUST NOT show what only
JavaScript knows, which can sleep behind a locked screen. It MUST offer to hang up, and to mute the microphone
and, where that is possible, the replies, or to resume a held call. It MUST be on the lock screen, which names
only a voice call if the user hides sensitive notifications.

#### Scenario: the user mutes on the lock screen

- **WHEN** the user presses Mute in the notification while the phone is locked
- **THEN** nothing said from then on leaves the phone, and the notification and the dock show it as muted

#### Scenario: both mutes in the notification

- **WHEN** Android cuts the words on the two buttons
- **THEN** each still says what a press does now, and neither can be taken for the other
- **AND** a mute counts at once, and no older order to unmute can undo it

#### Scenario: the call moves

- **WHEN** a call moves to another thread
- **THEN** the notification shows the name of that thread

#### Scenario: an app whose JavaScript and native code differ in age

- **WHEN** one of the two does not know the thread's name, the states or Mute
- **THEN** calls work, and the notification leaves out what it lacks

### Requirement: muting the spoken replies

A Streaming call MUST offer Mute replies. While muted, the server MUST make no speech and need no connection
for it. It MUST send silence instead, for as long as reading takes, so that words, steps, interruptions and
what the user has heard go on as with a voice. The microphone stays on. The device MUST keep the choice, for
this call wherever it goes and for later ones. Codex makes the voice of a Codex Live call, so that one MUST NOT
offer it.

#### Scenario: a muted presentation

- **WHEN** the agent presents three steps on a muted call
- **THEN** each step stays for 35 ms a letter and at least 2.5 seconds before the Stage shows the next one
- **AND** no connection to text-to-speech is opened

#### Scenario: the user mutes in the middle of a reply

- **WHEN** the user presses Mute replies while a reply is heard
- **THEN** it falls silent at once and plays on without a sound
- **AND** the rest of it is heard if the user unmutes before it ends

#### Scenario: the user unmutes

- **WHEN** the user unmutes while a reply that began muted is still being shown
- **THEN** that one ends in silence, and the next one is spoken, also when it was written before

#### Scenario: the user talks over a muted reply

- **WHEN** a reply plays without a sound and the user speaks at a normal level
- **THEN** that interrupts it, since the microphone can hear no echo of it

#### Scenario: a long muted answer

- **WHEN** all text of a long answer arrives at once on a muted call
- **THEN** its first 120 letters appear at once, which is about what the captions hold
- **AND** the rest follows at about 28 letters a second, so that no line goes before it could be read
- **AND** in a narrow window or on a phone, where a line holds few letters, captions of any size have four lines
- **AND** another reply takes its place no sooner than reading all of it takes

#### Scenario: a short muted answer

- **WHEN** the agent writes "Let me look at that." and then its answer on a muted call
- **THEN** each is shown whole as soon as it is written, and the first holds back the second by 35 ms a letter
  at most

#### Scenario: a muted answer is over

- **WHEN** a muted reply is over
- **THEN** its last lines stay until the user speaks or another reply begins
- **AND** they go within a few seconds once the user unmutes, and when the call ends or leaves the thread
- **AND** they don't come back, whether the user mutes again, the call returns or the next reply is cancelled

#### Scenario: muting changes no settings

- **WHEN** another device has made the thread's permissions stricter, or the call has moved to a thread whose
  composer nobody opened, and the user presses Mute replies
- **THEN** the replies are muted, and neither the permissions nor any other run setting of the thread change

#### Scenario: an older server

- **WHEN** the server does not say that it can mute replies during a call
- **THEN** it speaks them as before, and the client plays them without a sound and tells the server nothing,
  since an unknown command would end the call

### Requirement: barge-in

Web, desktop and Android MUST silence the speaker completely as soon as the user talks over a reply:
when the microphone hears a voice for about 200 ms while the call talks, or when the first real words of
the user arrive. The microphone MUST stay on, and no spoken command is needed. A click MUST NOT silence
the call. Neither MUST words that only show the user listens, such as "okay", "mm-hmm" or "got it", nor
words that arrive after the answer to them has begun.

#### Scenario: the user interrupts the call

- **WHEN** the user starts talking while the call is in the middle of a reply
- **THEN** the speaker is silent within a fraction of a second, not only quieter
- **AND** the call keeps listening

#### Scenario: the user only agrees

- **WHEN** the user says "okay" or "mm-hmm" while the call talks
- **THEN** the reply can be heard, also when that was loud enough to silence it at first

#### Scenario: the words of a question arrive late

- **WHEN** the call has begun to answer before the words of the question arrive
- **THEN** the answer can be heard

### Requirement: an interruption that was none

A voice alone MUST silence the speaker only until it proves to be an interruption: by real words, or by
going on loud for over a second. When it ends without either, or its words only agree, the reply MUST be
heard again. A voice that ends as soon as the speaker is silent was the call's own. The client MUST then
take a louder one to silence that call again.

#### Scenario: a laptop hears its own speaker

- **WHEN** what is left of the call's voice after echo cancellation is loud enough to silence it
- **THEN** the reply comes back shortly after, and the same echo does not silence it again

### Requirement: a noise over a streaming reply

On a Streaming call, a loud sound MUST at once turn the reply down, and no more than that. The reply MUST be
back as soon as the sound is over. It MUST pause only when the sound goes on like a voice, for about 150 to
200 ms, or when words arrive, and only words cancel it. A pause without words MUST end by itself within a
second of the sound, or after 2.5 seconds if that goes on, and the reply goes on where it stopped.

#### Scenario: the user coughs or types during a reply

- **WHEN** the microphone hears a short noise while a reply is heard
- **THEN** the reply is quieter for a moment and does not stop

#### Scenario: a noise goes on

- **WHEN** a noise like a voice goes on for ten seconds and no words come of it
- **THEN** the reply is silent for at most 2.5 seconds, and then goes on over the noise

#### Scenario: a short or a quiet word

- **WHEN** the user says "Stop", too short for a voice or too quiet to turn the reply down, and the word is
  recognized
- **THEN** the reply is cancelled

#### Scenario: the call recognizes itself

- **WHEN** no sound stood out from the reply, and most of the recognized words are ones it has just said
- **THEN** they are taken for its echo, and it goes on

#### Scenario: words are repeated

- **WHEN** a provider sends words that have interrupted a reply again, or as final ones
- **THEN** they do not interrupt a reply that began since

#### Scenario: a loud speaker beside the microphone

- **WHEN** a fifth of the reply's loudness gets back into the microphone
- **THEN** the reply is turned down for it once and not over and over
- **AND** a voice at normal loudness still turns it down at once and pauses it

### Requirement: hearing the call again

An interrupted reply MUST stay silent to its end, also when the provider goes on with the same sentence
after the interruption. The speaker MUST come back when the provider reports a new reply or the call
begins one, when a new handoff result arrives after the interrupted reply has ended, or when the user
holds and resumes the call. Only words that go on with an open sentence within three seconds MAY be taken
for the old reply. The sound of listening is no new reply.

#### Scenario: the voice goes on with its sentence

- **WHEN** the user interrupts "First, the fee table" and the call goes on with "which holds every venue"
- **THEN** the rest of the sentence is silent
- **AND** the next reply can be heard from its beginning

#### Scenario: the user was still talking when the reply began

- **WHEN** the provider reports a new reply while the client still waits to see if a voice lasts
- **THEN** that voice does not silence the new reply

#### Scenario: a new reply does not look like one

- **WHEN** a later reply begins with a small letter, or its words arrive only once it is complete
- **THEN** it can be heard

### Requirement: silence while Android suspends the app

The Android app MUST turn the speaker back on by itself when the system suspends the code that follows the
call.

#### Scenario: the phone is locked after an interruption

- **WHEN** Android suspends the app's JavaScript while the speaker is silent
- **THEN** the speaker is on again within a few seconds

### Requirement: local-only barge-in for Codex v3

Barge-in on Codex v3 MUST use the local speaker mute at 0% playback. Clients MUST NOT send
`response.cancel` or `output_audio_buffer.clear` over the WebRTC data channel. Codex v3 rejects both
event types and closes the call on `response.cancel`. Clients MUST keep reading incoming lifecycle
events. Web and desktop MUST report media diagnostics using only known event names and counts.

#### Scenario: the user interrupts a Codex v3 reply

- **WHEN** the user interrupts a reply on a Codex v3 call
- **THEN** the client mutes the local speaker and keeps the microphone on
- **AND** the client sends neither cancellation nor buffer-clear frames
- **AND** the speaker comes back when the next reply begins

### Requirement: connected chime

Web and desktop MUST play a short two-tone chime once when a call first connects, whatever the
notification settings are. The sound MUST be prepared within the user's own click on Call, so the browser
allows it, and MAY start up to two seconds late. A call that is on hold when it connects MUST NOT chime,
nor MUST a reconnect or an answer. A client that skips the chime MUST log why. A call that never connects
MUST leave no audio running.

#### Scenario: the call connects and then reconnects

- **WHEN** a call connects while notification sounds are off, and later loses and regains its connection
- **THEN** it chimes once, when it first connects

#### Scenario: the browser blocks the sound

- **WHEN** the browser does not start the audio in time
- **THEN** the call goes on without a chime and the client logs a warning

### Requirement: quick call setup

Web, desktop and Android MUST send the offer once candidate gathering is complete, or 200 ms after the
first UDP address that is reachable from outside. Without one they MUST wait for completion for at most
2,500 ms and then use the addresses found.

#### Scenario: gathering stalls after the first outside address

- **WHEN** a STUN server answers at once but gathering does not complete
- **THEN** the offer goes out 200 ms after that answer

#### Scenario: only local addresses are found

- **WHEN** no address is reachable from outside
- **THEN** the offer goes out when gathering completes, or after 2,500 ms

### Requirement: active call controls

An active call that listens MUST show a waveform without a Live label. The client MUST show
Connecting during setup or reconnection, and On hold when the call is held. An
occupied seat in Live Voice settings MUST show an accessible green status dot.
Where the panel hides the chat, the pill MUST float over its lower edge, centered, and the panel MUST keep
all of its height. Files, diffs and diagrams MUST be able to come out from under the pill.

#### Scenario: maximizing the Stage during a call

- **WHEN** the user maximizes the Stage during an active call
- **THEN** the call's state, Mute and End remain reachable
- **AND** the panes reach the lower edge of the window

#### Scenario: the end of what is on the Stage

- **WHEN** a file, a diff or a diagram under the pill is scrolled to its end, or the call highlights its last
  lines
- **THEN** they are above the pill, and above captions that lie over that end
- **AND** a terminal ends above the pill, and a page and a table have the whole pane

### Requirement: calls on a Stage read from afar

On web and desktop, a call's controls MUST grow with the scale of the Stage they belong to, never below their
normal size, and MUST fit the window. On a phone they keep their normal size. Nothing MUST move while words
come and go.

#### Scenario: words come and go

- **WHEN** a reply ends on a maximized Stage at 225 percent and its words go away
- **THEN** nothing on the Stage moves

### Requirement: starting a call from the Stage

While the Stage hides the chat and no call is on, Start call MUST float in the pill's place at its normal
size, offered and disabled as in the composer. A terminal or browser that is not on the Stage MUST NOT get it.

#### Scenario: a call on a projector

- **WHEN** a maximized Stage at 225 percent has no call, and the user presses Start call on it
- **THEN** the call starts without the chat coming back, and its controls take the button's place
- **AND** the controls are at 225 percent too

### Requirement: call controls in a narrow window

Where a sheet covers the chat, the pill MUST be in that sheet, whatever the layout. Where not all buttons
fit, the microphone, the state, Mute replies and End MUST stay, and the others MUST be in a menu of the pill.

#### Scenario: a call on a phone

- **WHEN** a call is on in a phone's browser, and the Stage opens beside the chat
- **THEN** End call can be pressed over the Stage, and in the chat once the user goes back to it

### Requirement: words over the Stage

While the Stage hides the chat, web, desktop and Android MUST show what is being said over it, in at most two
lines, or more if large or muted: the user's words, then the reply's, which take all lines unless the user's
words fit whole above them. They MUST be the latest words and MUST go away a few seconds after the last one,
except a muted reply. They MUST NOT appear while the chat is in view, take clicks beside their box, or be read
out by a screen reader as they arrive.

#### Scenario: a long reply over a diagram

- **WHEN** the call explains a diagram that fills the workspace
- **THEN** two lines follow its voice, with nothing left of the question
- **AND** the diagram is free again shortly after it stops

#### Scenario: a highlight at the end of a diagram or a file

- **WHEN** the call highlights the last node of a zoomed diagram, or the last lines of a file or diff, on a
  Stage that hides the chat
- **THEN** they come into view above the controls and above captions at the bottom

#### Scenario: the text of a streaming reply is far ahead of its voice

- **WHEN** all text of a long streaming reply has arrived and its first sentence is being heard
- **THEN** the lines show that first sentence, not the end of the reply

#### Scenario: the user talks over a reply

- **WHEN** the user talks over a reply whose words are shown
- **THEN** those words go together with the change to listening, before any new words arrive

### Requirement: a question belongs to one reply

The Stage captions and the phone's Call view MUST drop the user's line when the next distinct reply
begins. A pause, a hold or more words of the same reply MUST NOT count as a new reply.

#### Scenario: a presentation resumes

- **WHEN** the user asks to go on and the call presents several steps
- **THEN** the request may appear above the first step heard and is gone when the next step speaks
- **AND** this holds even when both steps begin with the same words

### Requirement: size of the captions

Web and desktop MUST offer captions off, normal, large and very large, beside the call's controls and in the
Voice settings. The device MUST keep the choice, which starts as normal. Normal ones have two lines, and larger
ones three, or four if muted in a narrow window. Their size MUST follow the window, not the Stage's zoom. In
large ones a capital is at least 3 percent of the height of a 16:9 picture, and very large ones are half as
large again.

#### Scenario: a room reads along

- **WHEN** large captions are on and a 100 inch picture shows the Stage at 1080p or 4K, at any zoom
- **THEN** a capital is about 38 mm high, and can be read from five metres

#### Scenario: captions are off

- **WHEN** the user turns captions off
- **THEN** nothing is shown over the Stage, also when replies are muted

### Requirement: the box of the captions

On web and desktop, captions MUST have an opaque box that is as wide and as high as the lines in it, up to a
limit. Text MUST start at a fixed edge, so that no word moves sideways while others come in. Captions MUST NOT
change the size of anything on the Stage. While they are at its end, files, diffs and diagrams in the lowest
row MUST scroll far enough for their last lines to come above them, and lines under them do not count as shown.

#### Scenario: the user's words no longer fit

- **WHEN** a reply of one line answers a question of three lines
- **THEN** the box is one line high, without empty lines where the question was

#### Scenario: a page beside a file

- **WHEN** an HTML page and a file are side by side and captions are turned on, change size or go away
- **THEN** both keep their size, and the page is not cut off
- **AND** the user moves the captions away to see what they cover of a page or a table

#### Scenario: a highlight at the end

- **WHEN** the call highlights the last node of a zoomed diagram, or the last lines of a file
- **THEN** they come into view above the captions
- **AND** a diff can be scrolled until its last line is above them, also when they were moved up a little

#### Scenario: scrolling a file by voice under the captions

- **WHEN** captions lie over lines 34 to 40 of a file and the user says "scroll down"
- **THEN** the agent has heard that line 33 is the last one in view, and the file goes on from there

### Requirement: moving the captions

On web and desktop, the user MUST be able to move the captions anywhere over the Stage above the call's
controls, by dragging the box or with the arrow keys while it has the focus. The device MUST keep the place.
The box MUST stay whole in view when it grows or the window changes. A double click on it, and Move back in
the menu of the captions, MUST bring it back to the bottom center.

#### Scenario: a diagram under the captions

- **WHEN** the user drags the captions from the bottom to the top right corner
- **THEN** they stay there for the next words, the next call and in a smaller window
- **AND** a longer reply grows away from the edge

#### Scenario: words end while the user moves them

- **WHEN** the last words go away while the user drags the box or it has the focus of the keyboard
- **THEN** they stay until the user lets go

### Requirement: captions on the phone

While the Stage covers the thread of a call, the Android app MUST offer captions that are off, normal or large,
normal by default and kept on the device. They MUST always show the last lines whole: two when normal, three when
large, and four of a muted reply. This holds at every font size of the system and while words come in. What the
user said stays above the reply only where both fit whole.

#### Scenario: choosing the captions on a phone

- **WHEN** the user presses Captions in the call's controls
- **THEN** off has crossed-out captions beside it, and normal and large a letter that grows with them
- **AND** a check marks the choice, and the button itself is crossed out and lit while captions are off

#### Scenario: a reply longer than the captions

- **WHEN** a reply of six lines is heard, also at the largest font size of Android
- **THEN** its last two lines are shown, and a new line moves the first of them out whole

#### Scenario: code under the captions

- **WHEN** captions are over a file, a diff or a tall diagram on the phone
- **THEN** they fill the lower edge from side to side, and nothing shows through or below them
- **AND** the last lines can be scrolled above them, and stay there when the words go away

#### Scenario: large captions on a phone

- **WHEN** the user picks large, and a muted reply fills its four lines
- **THEN** most of the Stage stays free in portrait

### Requirement: transcripts

Everything said on a call MUST appear in the thread once, whole and in one place. Partial
phrases MUST be shown live and never persisted. A finished phrase MUST be persisted as a runless
thread row without starting a turn, and MUST be carried into the context handoff of a later
provider switch. What was still being said when the call ended MUST be saved.

#### Scenario: a phrase finishes

- **WHEN** the user finishes a spoken phrase during a call
- **THEN** the phrase is saved as its own thread row without starting a turn
- **AND** a later provider switch carries it in the handoff context

#### Scenario: the call ends in the middle of a sentence

- **WHEN** a call ends while someone is speaking
- **THEN** what was said so far is saved

### Requirement: phrases the provider splits

When the provider ends a phrase only because the other side made a sound or acknowledged it,
what follows MUST extend the same row. It MUST NOT once the other side has replied, so that two
requests never become one, also when the provider finishes the first only later. Two replies MUST NOT
become one across a request, also when the first one broke off or was still being said then. Sounds the call makes while it listens MUST NOT get rows. What the
user says MUST, also when it is only "uh-huh".

#### Scenario: an acknowledgement interrupts a sentence

- **WHEN** the user goes on with a sentence after the call says "Mm-hmm"
- **THEN** the thread shows the whole sentence in one row
- **AND** no row for the acknowledgement

#### Scenario: the call answers between two requests

- **WHEN** the user says "Show my branch", the call answers, and the user says "Run the tests"
- **THEN** the thread's agent is asked only to run the tests
- **AND** "Show my branch" has a row of its own, even if the provider has not finished it yet

#### Scenario: the user asks while a reply breaks off

- **WHEN** the call's reply ends with "It", the user asks for something meanwhile, and the call answers
- **THEN** the answer has a row of its own

#### Scenario: both talk at once

- **WHEN** the call says a few words while the user is in the middle of a sentence
- **THEN** the thread shows the user's whole sentence in one row

### Requirement: answers read back

A call that reads out an answer it was given MUST NOT add a second copy of it. Speech MUST be
left out only when it clearly repeats an answer the thread already shows. Speech with another
outcome, negation or number, or that says something the answer does not, MUST be saved, and so
MUST anything in doubt. The same words in another order can tell something else.

#### Scenario: the call reads out a handoff's answer

- **WHEN** the call repeats the answer of the turn it handed over
- **THEN** the thread keeps only the turn's own answer

#### Scenario: the call gets the outcome wrong

- **WHEN** the answer says a deployment succeeded and the call says it failed
- **THEN** the thread keeps what the call said

#### Scenario: the call swaps two outcomes

- **WHEN** the answer says production passed and staging failed, and the call says the reverse
- **THEN** the thread keeps what the call said

### Requirement: handoffs

A handoff MUST use the thread's normal turn delivery. The call's picked provider, model, and
options apply until superseded by a model selection on the thread.

#### Scenario: the user changes the model during a call

- **WHEN** the user picks another model in the composer while a call is live
- **THEN** the next handoff runs on it
- **AND** a running one keeps its own

### Requirement: handoff permission and interaction modes

A call MUST apply modes picked at start or configuration at most once, before the next handoff.
A newer update on the thread supersedes the corresponding pick, also when it lands while the call is
applying the pick, and MUST NOT fail the handoff. What calls themselves applied is no newer update.
Moving a call leaves the destination thread's modes in effect until the call is configured there.
If applying a mode fails, the handoff MUST report the failure and send no work to the agent.

#### Scenario: a device tightens a thread's permissions while a call is live

- **WHEN** a thread's mode changes after the call's last pick, including while the call is
  connecting or waiting for an earlier send
- **THEN** the next handoff keeps the thread's newer mode

#### Scenario: a mode changes while the call applies its own pick

- **WHEN** the user picks a stricter mode in the thread just before the call's looser pick is applied
- **THEN** the stricter mode stays and the handoff runs with it

### Requirement: modes that have to wait for a turn

When a thread can't take a call's stricter permission mode yet, because a turn or background work holds
its session, a request MUST NOT be sent. The call MUST say and show the reason once per request, and the
request MUST stay in the thread. A looser mode MUST NOT hold up a request, which runs with the thread's
own mode. The next request after that work ends MUST try the mode again without a new pick.

#### Scenario: stricter permissions are picked while the agent works

- **WHEN** the user picks stricter permissions during a turn that can't take them, and then asks for work
- **THEN** the call says that the agent still works with the old permissions, and nothing is sent
- **AND** once the turn has ended, the user's next request runs with the stricter permissions

### Requirement: joining a running turn

A message with automatic delivery, spoken, typed or from an agent, MUST join a running turn only if that
turn started with the modes the thread has at dispatch. Otherwise, also when the turn recorded none, it
MUST queue for its own turn without deferring a steer. An explicit steer MUST still join. While the turn
has a question open that the next message answers, the message MUST go to that turn.

#### Scenario: the modes change during a turn

- **WHEN** a thread's mode changes during a turn, even just before a handoff is dispatched
- **THEN** the handoff queues separately and runs with the thread's modes

#### Scenario: a spoken answer after the modes changed

- **WHEN** a running turn has a message-based question open and the thread's modes changed since it started
- **THEN** the user's spoken answer reaches that turn

#### Scenario: a scheduled prompt waits for its own turn

- **WHEN** a task's prompt is queued because the modes changed and the task fires again during that turn
- **THEN** the prompt stays queued until the turn ends or the user sends it now

### Requirement: background results and turns with other modes

A background result MUST join a running turn only if that turn started with the thread's modes, or if it
works on a goal, which can wait for the result. Otherwise the result MUST start a turn of its own.

#### Scenario: a background result after the modes changed

- **WHEN** a launched thread or a delegated task reports back to a turn that started with other modes
- **THEN** the result starts a turn of its own once that turn ends
- **AND** if the turn works on a goal, which can wait for the result, it joins that turn

### Requirement: voice-aware handoff instructions

The coding agent MUST be told that its final reply will be spoken. It MUST be asked for one to four
short, conversational sentences unless the user asks for detail, to summarize file references and
tables naturally, to give a short summary of delegated work, to apply requested Stage changes
before it replies, and to claim no change that no tool result shows.

#### Scenario: a spoken request reaches a coding agent

- **WHEN** a handoff starts or steers a turn
- **THEN** the agent receives the spoken request and instructions for a concise spoken reply

### Requirement: what the agent is told of the Stage

With each spoken request, the agent MUST be asked to explain one visual beat with its reply and several with a
presentation. It MUST be asked to prefer highlighting nodes of an open diagram over drawing another, and to
move or clear a highlight when it talks about something else. While the Stage covers the tall, narrow screen
of the call's client, it MUST be asked to draw diagrams top to bottom.

#### Scenario: a request from a phone

- **WHEN** the user asks for a diagram on a phone that is held upright
- **THEN** the agent is asked to draw it top to bottom, and not on a wide window

### Requirement: presentations

An agent MUST be able to present one to twelve steps on the call that asked for its turn, each with words to
say and optionally a change of the Stage: anything it can show, arrange, focus or close there. For each step
the Stage MUST change first, then the call says the words. What is said MUST fit one frame and end with a
sentence or a word. The tool MUST return once the call accepts it, and tell the agent to advance with the
steps by Mermaid highlights or a change of item, never a page timer.

#### Scenario: the agent explains a flow

- **WHEN** a turn presents a diagram, then some of its nodes, then lines of a file
- **THEN** each visual appears as the call begins to speak about it

### Requirement: checking presentation highlights

The presentation tool MUST give compact Stage line previews for new steps with file or snippet ranges,
identifying the step and any requested pane. It MAY limit the number of ranges per item. Playback MUST
start without waiting for previews.

#### Scenario: code in two panes

- **WHEN** the first step highlights two snippets and the second highlights the first snippet again
- **THEN** one answer identifies both panes in step one and the new range in step two

### Requirement: a step the Stage cannot show

A step whose Stage change fails MUST still be said, without the changes that follow the failed one. Closing a
pane that is not there MUST count as done. The next spoken request MUST tell the agent which steps the user
did not see in full and why, once. If the steps wait for a call instead, the agent MUST be told at once.

#### Scenario: the pane to close is gone

- **WHEN** a step closes pane 3 and shows a file, and only two panes are open
- **THEN** the file is shown before the step is said, and the agent is told of no failure

#### Scenario: a quote is not in its file

- **WHEN** the first step quotes code that its file lacks, and the user later asks something
- **THEN** that request tells the agent why step 1 was not shown, and the request after it does not

### Requirement: one step shows several things

A step MUST be able to show one thing or a list of up to four, each in the pane it names. They MUST be
shown in their order before the step is said, and each MUST count as a change of its own when the step is
cut off, resumed or stopped by the user. The last one has the focus unless the step says otherwise.

#### Scenario: a part of a diagram and its code

- **WHEN** a step highlights the gateway of the diagram in pane 1 and its function in pane 2
- **THEN** both are on the Stage before the step is said
- **AND** neither is highlighted once the presentation is over

#### Scenario: a step is cut off between two panes

- **WHEN** the user interrupts after the first of two changes and later says "Keep going"
- **THEN** only the second is made before the step is said

#### Scenario: one of them cannot be shown

- **WHEN** the second of three things a step shows quotes code that its file lacks
- **THEN** the first stays, the third is not shown, and the step is still said

### Requirement: the first visual waits for earlier speech

Before showing or resuming a step, Streaming MUST wait for the client to finish playing earlier replies,
including those still being prepared, unless they fail or are interrupted. Codex Live MUST wait for the
end of a reply it reports in progress, with a limit in case that report never comes. An idle call MUST
begin at once.

#### Scenario: a second turn presents while the first answer plays

- **WHEN** an earlier answer is playing and an introduction is queued ahead of the first step
- **THEN** the Stage stays as it is until both have played, then shows the step before its words

#### Scenario: the user interrupts while the first step waits

- **WHEN** the user asks a new question or changes what the Stage shows before the earlier reply ends
- **THEN** the Stage stays as the user left it and the presentation can resume from its first step

### Requirement: a presentation waits for the voice

A step MUST NOT begin before the call has said the one before it, by the end of that reply as the provider
reports it. The reply MUST have most of the step's words and the ones it ends with, or say it in other words
with nothing after it. How a step begins, a reply that was going on when it was asked for, and talk about
something else MUST NOT count. Nothing else MUST be said between two steps.

#### Scenario: the user says okay in the middle of a step

- **WHEN** the provider ends the reply at the user's "okay" and then goes on with it
- **THEN** the Stage stays as it is until the step has been said

#### Scenario: the call says something else first

- **WHEN** the call says "One moment while I open that" before the step
- **THEN** that is not taken for the step, also when the step is "Open the first one"

#### Scenario: a step uses its last words twice

- **WHEN** the reply to "It goes to the worker and returns to the worker" ends at the first "worker"
- **THEN** the step has not been said yet

### Requirement: a step nobody heard

Each step MUST have a longest time, which no sound or talk can extend without end. A step that was heard in
part by then MUST let the next one begin. When the provider refuses a step or nothing of it was heard, the
presentation MUST stop at that step and keep it to be resumed.

#### Scenario: the call stays silent

- **WHEN** the provider takes the first step and never says it
- **THEN** no other step changes the Stage or is given to the call

### Requirement: interrupting a presentation

A presentation MUST stop at once when the user talks over it with more than an acknowledgement, asks for or
types something, or changes what the Stage shows, and when the call moves, ends, or begins another
presentation. On Codex Live it MUST also stop when the call is held. Clients MUST tell the server of an
interruption they are sure of and, on Codex Live, of a hold and its end.

#### Scenario: the user asks a question

- **WHEN** the user talks during the second of five steps
- **THEN** no later step changes the Stage or is said

#### Scenario: the words arrive only once complete

- **WHEN** the provider reports "Hold on, what is that?" without its parts
- **THEN** the presentation stops, but not when it reports the request that began it that late

### Requirement: looking closer does not stop a presentation

Only opening, closing or moving an item by hand, choosing another turn of a diff, bringing another tab to the
front, or changing the layout between split, Stage and chat MUST count as the user changing what the Stage
shows. Focusing a pane, zooming, resizing panes or the chat, changing the rows, selecting, and unfolding lines
MUST NOT stop a presentation. A step that names no pane or item MUST be about what the presentation showed or
focused last.

#### Scenario: the user clicks another pane

- **WHEN** the user clicks pane 2 and zooms in during a step, and the next step shows a file in pane 1
- **THEN** the presentation goes on, and the file opens in pane 1

#### Scenario: the next step does not name its diagram

- **WHEN** the user clicks the second of two diagrams while the call explains the first, and the next step only
  names nodes to highlight
- **THEN** they are highlighted in the first diagram

### Requirement: a Streaming presentation begins in a silence

No reply or presentation MUST begin while words of the user are still coming in. Once they are final, they
stop a presentation that has not begun, as an interruption would. If they come to nothing, or no new ones
come for three seconds, it MUST begin. An interruption MUST stop only a presentation that the reply it names
belongs to, and neither its late arrival nor the end of an earlier reply may stop one that began since.

#### Scenario: the user asks something else while the agent prepares a presentation

- **WHEN** a presentation is ready in the middle of the user's next sentence
- **THEN** the Stage stays as it is and nothing is said, and the sentence becomes a request
- **AND** its agent knows that the presentation stopped before its first step, and can resume it

#### Scenario: the user pauses in the middle of a sentence

- **WHEN** a presentation is ready, and the provider takes the user's sentence for finished only after 2.5
  seconds of silence
- **THEN** the presentation does not begin in that silence

#### Scenario: only a noise

- **WHEN** a noise is taken for the beginning of a word while a presentation is prepared or as it begins, and
  nothing comes of it
- **THEN** the presentation is said from its first step

#### Scenario: an earlier reply ends just after a presentation began

- **WHEN** the user has asked for a presentation over a reply, and that reply ends as the presentation begins
- **THEN** the presentation goes on

### Requirement: the thread keeps what was heard of a presentation

On both engines, each step that the user has begun to hear MUST have one row with its words in the thread the
presentation is about, in the order heard. It MUST stay after an interruption, a reload and a move of the
call. A step that is said again MUST keep its row. On Codex Live, the row MUST hold what the call really said,
however little, and nothing of another step. A step that nobody heard MUST NOT get a row.

#### Scenario: the user interrupts the first step and goes on later

- **WHEN** the user interrupts the first of three steps with a question
- **THEN** the thread shows the step's words with "Stopped during step 1 of 3", then the question
- **WHEN** the user then says "Keep going" and hears all of it
- **THEN** the thread shows each step once, and nothing about a stop

#### Scenario: a step is replaced before it is heard

- **WHEN** another presentation replaces one whose first step has not begun to sound
- **THEN** the thread has no row of that step

#### Scenario: the agent moves the call during a step

- **WHEN** the call moves to another thread in the middle of a step
- **THEN** the thread it leaves shows the step and where it stopped, and the other thread shows neither

### Requirement: the thread tells where a presentation stopped

When a presentation stops before its end, the row of the last step heard MUST say how far it got. It MUST NOT
say so anymore once the presentation goes on.

#### Scenario: the user hangs up between two steps

- **WHEN** the user hangs up after the second of five steps was said, and before the third is heard
- **THEN** the second step's row says "Stopped after step 2 of 5"

### Requirement: whether a Streaming step was heard

The client's report of what it played MUST decide whether a step was heard. Without one, as after a hang-up,
a step MUST count as heard once the client has had it for half a second with nothing to play before it. A step
whose end is reported MUST NOT be said again, also when the user already talks by then. The final reply MUST
follow the same decision.

#### Scenario: the user already talks when a step begins

- **WHEN** a step reaches the client while the user talks, and the client reports that none of it was played
- **THEN** the thread has no row of it, and the presentation stopped after the step before

### Requirement: a request said over a Streaming presentation

It MUST wait for the client's report before it goes to the thread, at most two seconds. Without a report by
then, the presentation MUST stop, and the request MUST tell the agent where.

#### Scenario: the report does not come

- **WHEN** the user asks something during the first of two steps, and the client reports nothing
- **THEN** two seconds later the call falls silent, and the request goes out and names that step

#### Scenario: a step ends as the user begins to talk

- **WHEN** the client reports the end of the first step just after the server has the user's question
- **THEN** the presentation stopped after that step, and "Keep going" begins with the second one

### Requirement: a highlight belongs to its presentation

When a presentation ends or stops, what it has highlighted on the Stage MUST go, and what was highlighted
there before MUST NOT come back. Nothing else on the Stage MUST change with it. A highlight that someone else has
set since then MUST stay, also the same one. When the presentation goes on, its highlights MUST be back first,
but not on what was opened or drawn anew since.

#### Scenario: the user interrupts a step with a highlight

- **WHEN** the user interrupts a step that highlights the gateway of a diagram, and later says "Keep going"
- **THEN** the diagram stays open without the highlight, and has it again once the presentation goes on

#### Scenario: the agent highlights something for an answer

- **WHEN** a presentation is paused, the agent highlights the database for an answer, and the user goes on
- **THEN** the highlight of the step that is said again is there while it is said
- **AND** nothing is highlighted once the presentation is over

#### Scenario: two steps about the same node

- **WHEN** a step repeats the highlight of the step before it
- **THEN** that highlight is gone too once the presentation is over

### Requirement: nothing of a stopped presentation comes late

A change of the Stage that has not been made when a presentation stops MUST NOT be made, and none MUST be
made over what the user has shown there since. Taking back its highlights is not such a change. Of several
presentations asked for at once, the last MUST be the one that is played. None MUST begin over what the user
said or showed since the agent asked for it, however long it takes to find its call.

#### Scenario: the user holds the call while a file is read

- **WHEN** a step still looks up the lines of a file and the user holds a Codex Live call
- **THEN** the Stage stays as it is

### Requirement: resuming a presentation

The call MUST keep the steps that were not said to their end until it moves or begins another presentation.
The agent MUST be able to resume them as they are, without giving them again. The step that was cut off MUST be
said from its beginning, and none before it. What it has already changed on the Stage MUST NOT be repeated, not
even to bring back what it showed, apart from its highlights.

#### Scenario: the user says keep going

- **WHEN** the user has interrupted the second of five steps and then says "Keep going"
- **THEN** the agent can resume the second to fifth steps

#### Scenario: the agent appends steps after an interruption

- **WHEN** an agent appends to a paused presentation
- **THEN** the additional steps wait with the paused steps until the presentation is resumed

#### Scenario: the step had closed a pane

- **WHEN** a step that closes the first pane is cut off and resumed
- **THEN** the pane that is first by then stays open

### Requirement: a presentation outlives its call

When a call ends, however it ends, the steps of its presentation that were not said to their end MUST wait for
the next call on the thread, as those of a presentation without a call. So MUST steps that the call ends
before it could take them. A later presentation MUST take their place, whether it waits there already or is
made on the next call. Resumed, they MUST keep their rows in the thread.

#### Scenario: the user hangs up in the middle

- **WHEN** the user hangs up during the second of three steps, calls again and says "Go on"
- **THEN** the call says the second and third steps, and the thread shows each step once

### Requirement: telling the agent of a stopped presentation

The next spoken request after a presentation stopped MUST tell the agent where that was, and that it is not to
be brought up. Other requests MUST NOT tell it, also not one that is sent first or is for another thread, unless
the first does not reach the agent, or the presentation goes on and stops again.

#### Scenario: the user asks for something else first

- **WHEN** the user interrupts a presentation with one request, and then asks for something unrelated
- **THEN** the first request tells the agent where the presentation stopped, and the second does not

### Requirement: a presentation without a call

A presentation MUST wait if the call that asked for it is absent from the thread, or if no call asked for the turn
and no Codex Live call is on the thread. The server MUST keep one for each of the sixteen threads used last,
for 15 minutes. Its first Stage change MUST be made right away unless a call is on the thread by then.
A spoken request on the thread MUST tell the agent that it waits. It MUST NOT play by itself.

#### Scenario: background research finishes before the call

- **WHEN** an agent presents its findings without a call, and the user then calls and asks for them
- **THEN** the first visual is open already
- **AND** the agent can play all steps by resuming

#### Scenario: the first step needs a window

- **WHEN** the first step only changes a window setting and no window can apply it
- **THEN** the presentation still waits for the call and the agent learns what could not be shown

#### Scenario: a turn of an ended call presents

- **WHEN** another call has started on the thread since
- **THEN** that call goes on undisturbed, with its own presentation and Stage

### Requirement: no summary of a presentation that still runs

A request to present MUST tell the agent that the presentation has only begun and can stop at any step, and
that the thread keeps what is heard. It MUST ask the agent to end its turn without a summary, or with one
sentence that is true however far the presentation gets.

#### Scenario: the user stops the first step

- **WHEN** an agent presents three steps and ends its turn, and the user then interrupts the first one
- **THEN** the agent has not been asked for any sentence about the other two

### Requirement: a presented answer is said once

Once the call has taken words of the steps a turn asked for, the turn's final reply MUST NOT be read out for the
requests it had by then. Words of another turn's steps MUST NOT count. A
request that joins the turn later MUST still get it as its answer, and so MUST the next call when this one
ended before the turn did.

#### Scenario: the turn ends while the call presents

- **WHEN** the turn's final reply arrives
- **THEN** the thread shows it and the call says nothing of it

#### Scenario: the provider refuses the presentation

- **WHEN** the provider does not take the first step
- **THEN** the call gets the turn's final reply like that of any other turn

### Requirement: presentation diagnostics

The server MUST log one `live_voice.presentation.step` event at INFO for each step that ends or is cut off:
its number, how many there are, whether and how fast it changed the Stage, how long until the client painted
that, what ended the wait and how it went. It MUST NOT contain what is said, titles, paths or sources.

#### Scenario: a client paints a step

- **WHEN** the client paints the Stage revision a step made while the step is being said
- **THEN** the event has the time from the start of the step to that frame

### Requirement: what the agent has not heard

A spoken request MUST reach the coding agent together with the latest of what was said on the call that
its thread's agent has not been given: at most six rows and about 1,200 characters, oldest first, marked
as recent voice context that asks for nothing by itself, also from other threads the call was on. It MUST
be what had been said when the request was made. This context MUST be only in the prompt
the provider gets, never in the message the thread shows, nor in what the thread is named after.

#### Scenario: the provider hands over only the end of a conversation

- **WHEN** the user says "Switch back to stage verification V8", the call answers something else, and the
  provider then hands over only "Switch threads"
- **THEN** the agent gets "Switch threads" with both earlier lines in front of it
- **AND** the thread shows "Switch threads"

#### Scenario: another request follows

- **WHEN** the next request is handed over with nothing said in between
- **THEN** the agent gets that request alone

### Requirement: each word is given to an agent once

The server MUST count as given to a thread's agent only the words that a prompt really carries. What was
too long or too much for one request, what is said later in the same row, and everything beside a slash
command MUST stay for the next one. Requests that overlap MUST NOT both carry the same words, and a
request that could not be handed over MUST give them back.

#### Scenario: a row grows

- **WHEN** a row was given to the agent and the call then goes on in it
- **THEN** the next request carries only the new words

#### Scenario: a request fails after another took the rest

- **WHEN** one request carries the first part of a long row, the next one the rest, and the first one fails
- **THEN** the request after them carries the first part

#### Scenario: two requests overlap

- **WHEN** a second request is made while the first is still being handed over
- **THEN** only the first carries what was said before both

### Requirement: a handoff is what the user said

A handoff's prompt MUST be all of what the user said, even when the provider names only the end
of it. It MUST be the same message as the row that shows it, which moves into the run. Only what
was just said counts, finished or not: older speech MUST match word for word. A handoff that repeats one just
made, without anything new from the user, MUST NOT start another run.

#### Scenario: the provider hands over the end of a sentence

- **WHEN** the user asks for something and the provider's request holds only its last word
- **THEN** the thread's agent receives the whole sentence
- **AND** the thread shows it once

#### Scenario: the provider asks twice

- **WHEN** the provider hands over the same speech again under another id
- **THEN** one run answers it, once

#### Scenario: the provider asks again with more

- **WHEN** the provider hands over a request and, within seconds, the same request with more words after it
- **THEN** the agent is asked only for what was added
- **AND** all of it is asked for when that only makes a name longer, or when the call has moved since

#### Scenario: the user says the same again

- **WHEN** the user says "Run tests" twice within a second and the provider hands over both
- **THEN** the agent is asked twice

#### Scenario: the provider hands over a sound

- **WHEN** the provider hands over "[click" or "..." soon after a request that nobody took
- **THEN** the agent gets that request
- **AND** nothing is sent when the last thing asked was handed over already or taken back, or was said before
  the last request, also when the provider finishes it only later
- **AND** a second "[click" gets what was asked since the first one

#### Scenario: the user changes their mind

- **WHEN** the provider hands over "Run the migration" a minute after the user said not to
- **THEN** the agent is asked to run it, and the earlier words stay where they were

#### Scenario: the next call hands over what the last one left open

- **WHEN** a call ends before a question is answered and the next call hands it over
- **THEN** the row from the last call moves into the run
- **AND** the thread shows it once

#### Scenario: an older server saved a request twice

- **WHEN** a thread has a request as it was said and as a prompt the server wrote
- **THEN** the thread shows what was said, and the prompt only where that is missing

### Requirement: speech around a request

Speech that reaches T3 after the request it belongs to MUST NOT be shown again. What the user
says before or after a request MUST be kept, also when the call ends before the provider has
finished it.

#### Scenario: the transcript comes late

- **WHEN** the provider hands over one or more requests before their transcripts arrive
- **THEN** the thread shows each of them once

#### Scenario: the user goes on talking

- **WHEN** the provider finishes "Run the tests." after the user went on with "do not deploy"
- **THEN** both are saved, even if the user hangs up right then
- **AND** also when the provider corrected a word and finished with "Run the checks."

### Requirement: results reach the call without its client

The server MUST return a handoff's result to the call over the provider's own connection to it,
so that a client a locked phone suspends is not needed. The text MUST say which request it is
about. A result nobody heard because its call ended MUST
be spoken by the next call on the thread, if that starts soon after.

#### Scenario: the phone is locked

- **WHEN** a handoff finishes while no client is connected
- **THEN** the call speaks the result

#### Scenario: the call dropped while T3 worked

- **WHEN** the turn a dropped call handed over completes, before or after the user rejoins
- **THEN** the new call speaks its answer, without another run

#### Scenario: the call spoke to a phone that was gone

- **WHEN** a call drops, or its client gives up on the audio, within a minute of speaking a result
- **THEN** the next call speaks it again
- **AND** it does not after a call that the user ended

#### Scenario: the next call cannot start

- **WHEN** rejoining fails while a result is waiting
- **THEN** the call after that speaks it

### Requirement: a result is delivered by one side

A result MUST be published as delivered only when the provider confirmed all of it, and the
owning client MUST NOT send it then. Otherwise the client MUST send what was not confirmed. A
piece heard twice is better than a result nobody hears.

#### Scenario: the provider cannot speak updates

- **WHEN** the provider rejects the request or has no way to speak
- **THEN** the owning client forwards the whole result to the call

#### Scenario: the provider stops partway

- **WHEN** the provider takes the first piece of a text and refuses or never confirms the next
- **THEN** the owning client forwards the rest

### Requirement: handoff progress

A handoff MUST be published as queued, working and then done under one id. Until it is done
it MUST carry no text, so nothing is spoken or shown as a message for it. Codex acknowledges
the request itself.

#### Scenario: a handoff starts

- **WHEN** the call hands a request to T3
- **THEN** the thread shows the turn that works on it
- **AND** neither the thread nor the call receives a progress message

### Requirement: text the call can take

Text the server adds to a live call MUST stay below Codex's limit of 500 tokens, measured
with every word T3 puts around it and with a margin for code, links and scripts that take
many tokens. It MUST be shortened without splitting a character. T3 MUST NOT end a call
because Codex refused added text. When Codex itself ends it right after, without another
reason, the call MUST close with what Codex said about the text.

#### Scenario: a turn has a long answer

- **WHEN** a turn with a 4,000-byte answer full of code and links completes during a call
- **THEN** the call receives its beginning within the limit
- **AND** the thread keeps all of it

#### Scenario: Codex refuses added text

- **WHEN** Codex reports that added context has too many tokens during a live call
- **THEN** T3 leaves the call open

#### Scenario: Codex ends the call after refusing text

- **WHEN** Codex refuses added text and then closes the call with no specific reason
- **THEN** the user sees that the text was refused

### Requirement: pieces of speech

A result, check-in or image answer MUST be spoken in at most 500 bytes, with what T3 puts in front. A
longer one MUST end with a whole sentence, or a whole word when that would lose too much, and say that
the full details are in the thread, which keeps all of it. Any text that has the call speak MUST go in
frames of at most 500 bytes, without splitting a character.

#### Scenario: an answer is long

- **WHEN** a handoff's answer has 4,000 bytes
- **THEN** the call says its beginning and that the full details are in the thread
- **AND** the thread shows the whole answer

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
server asks the provider to speak its status and a short summary, omitting raw reports, and marks the published check-in as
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

### Requirement: asking OpenAI about Stage and call actions is opt-in

With the setting on and an OpenAI key saved for speech, the server MUST ask OpenAI's Decisions API which change
a spoken request wants to the Stage, the sidebar, Thread Details or the call's thread, and whether it asks for more. No rule or word list MAY decide what a user means. The setting MUST be off by
default. Codex Live waits 1,500 ms and Streaming 600 ms before the agent gets the request.

#### Scenario: the setting is off

- **WHEN** the user says "maximize the code" while the setting is off
- **THEN** the thread's agent gets the request without a delay

### Requirement: only actions that change something

The server MUST offer Decisions only actions that would change what the user sees on their screen, and no
two that would end in the same, because Decisions divides its confidence between those. A Stage out of
view MUST NOT be offered to be hidden or closed. Giving the chat and the Stage half the width each and
moving a background tab into a new Stage pane MUST be separate actions. Zooming needs a file, page or diagram
in view, and scrolling a client that can do it.

#### Scenario: Thread Details on the calling device

- **WHEN** the window on the call reports that Thread Details is hidden or open
- **THEN** Decisions can only show it or only hide it, respectively
- **AND** neither choice is offered when the window cannot control the panel

#### Scenario: the user wants to switch back on a hidden Stage

- **WHEN** the Stage is hidden or empty and the user asks to go back to another thread
- **THEN** hiding the Stage is not among the actions Decisions can choose

#### Scenario: a phone shows a diagram

- **WHEN** the Stage covers the chat on a phone, with one diagram open, and Decisions gets a request
- **THEN** one action shows the chat by hiding the diagram, one closes it, and the others zoom it
- **AND** neither a layout beside the chat nor a full screen is offered

#### Scenario: a zoom that ends at the normal size

- **WHEN** the scale is one step above 1
- **THEN** both zooming out and a reset are offered as the way back to the normal size

#### Scenario: the focused pane has a zoom of its own

- **WHEN** the focused pane alone is at 180 percent, the Stage at 100, and the user says "zoom in"
- **THEN** every pane is at the next step above 180 percent, so what they look at is larger

#### Scenario: the user wants another pane

- **WHEN** a pane has two tabs and the user says "split the screen, open up another pane"
- **THEN** the background tab gets a pane of its own, with its highlights

#### Scenario: the user scrolls by voice

- **WHEN** lines 1 to 40 of a file are in view and the user says "scroll down"
- **THEN** line 40 becomes the first line in view, and the highlight stays

#### Scenario: the user scrolls a diff, a table, a page or a diagram by voice

- **WHEN** one is in view on web or desktop and the user says "scroll down"
- **THEN** it moves by about nine tenths of what is in view, once, when the final text is there
- **AND** if it has nothing more to scroll that way, or no client answers within a second, the call claims
  nothing and the agent gets the request
- **AND** neither is offered while the user is on the Android app, whose Stage cannot do it

### Requirement: zooming a named pane by voice

With several zoomable panes in view, Decisions MUST be able to pick one by its content, position or
number. A zoom or reset for that pane MUST use its own scale and leave the others alone. The confirmation
and the note to the agent MUST identify the pane. No pane named means a change to all panes. An unclear
target or different zooms in one request MUST go to the agent without a change.

#### Scenario: a page beside code

- **WHEN** a page has focus at 100 percent, the file beside it is at 125 percent and the user asks to zoom in on the code
- **THEN** only the file grows to 150 percent and the page keeps focus

#### Scenario: two possible files

- **WHEN** two files are in view and the user asks to zoom in on the code pane
- **THEN** neither changes and the agent gets the request

### Requirement: hiding and closing by voice

Hiding MUST keep everything open and take the Stage out of view, and closing MUST remove from the Stage.
While only the chat is in view, bringing the Stage back MUST be offered, also when a phone closed its
sheet for itself alone. With several tabs in a pane, closing what is in view MUST leave the others.

#### Scenario: the user hides a diagram and wants it back

- **WHEN** the user says "hide this diagram" and later "bring it back"
- **THEN** the diagram is out of view and then in view again, with its highlight

#### Scenario: the user closes one of two tabs

- **WHEN** a file is open behind a diagram and the user says "close this"
- **THEN** the diagram closes and the file is in view

### Requirement: commands without fast routing

With Decisions off or without an API key, every spoken request MUST go to the thread's agent without a delay,
also one to switch the thread, for which the agent has a tool.

#### Scenario: a switch while fast routing is off

- **WHEN** the user says "Switch to Markets RS" while the setting is off
- **THEN** the thread's agent gets the request once and can move the call

#### Scenario: the user asks for a layout in their own words

- **WHEN** the user says “okay, can you even out those panes” while several are open and Decisions is on
- **THEN** Decisions picks the action and T3 gives the Stage rows and columns equal sizes

### Requirement: configuring fast viewport routing

Voice settings on web, desktop, and Android MUST expose Fast viewport routing
(gpt-6-luna) for either engine. While it is on without an OpenAI key, its row MUST say so and lead
authorized users to that key. Web and desktop settings search MUST take users to that setting when
either engine is selected.

#### Scenario: a speech key already exists

- **WHEN** fast viewport routing is on and the environment already has an OpenAI key for cloud speech
- **THEN** its row asks for no key
- **AND** the OpenAI row under Voice API keys says that fast viewport routing uses it

### Requirement: voice API keys in settings

Voice settings MUST list each environment's ElevenLabs and OpenAI keys in one section, say whether each is
saved and which features use it in the scope shown, and let authorized users save or clear it there.
Where a project's checkouts differ, the row MUST leave that feature out. Clients that may not know
about keys MUST NOT show the section. No key or part of one is ever shown.

#### Scenario: one key is saved for two features

- **WHEN** only an ElevenLabs key is saved, Streaming speech is ElevenLabs and Fast viewport routing is on
- **THEN** ElevenLabs reads as saved and used for Streaming speech
- **AND** OpenAI reads as not saved and needed for Fast viewport routing

#### Scenario: a key is removed while Automatic uses it

- **WHEN** both keys are saved, Streaming speech is Automatic and the user removes the ElevenLabs key
- **THEN** the confirmation says that Streaming speech goes on with OpenAI
- **AND** it names the features on this device that stop working

#### Scenario: a project has its own provider

- **WHEN** a project chooses OpenAI for Streaming speech and its environment ElevenLabs
- **THEN** the project's settings say that OpenAI's key is used for Streaming speech
- **AND** the environment's settings say that some projects use it

### Requirement: requests that only move the Stage

When a request asks only for a Stage, sidebar or Thread Details change, the server MUST make it and have the call
confirm it. It MUST save both the request and its confirmation in the thread without starting or
steering a turn. The first real words interrupt Streaming playback as usual, and any run already
underway continues. When the request also asks for other work, the server MUST make the change
at once and hand the whole request over.

#### Scenario: the user maximizes the code

- **WHEN** the user says "maximize the code" while a file is open
- **THEN** the Stage fills the screen and the call says that the file does
- **AND** no agent turn starts

#### Scenario: the user asks for more than the Stage

- **WHEN** the user says "close the diff and run the tests"
- **THEN** the diff closes at once
- **AND** the thread's agent gets the whole request

### Requirement: Streaming transcription

Streaming calls MUST use an explicit transcription language supported by cloud dictation when supplied by
the client and otherwise let the provider detect it. ElevenLabs MUST use Scribe v3 Live turn prediction
without key terms. After a 403 or model access denial at startup, the server MUST try Scribe v2 Realtime
with silence detection once and keep it until restart only if it opens.

#### Scenario: a speaker continues after a predicted pause

- **WHEN** ElevenLabs predicts the end of a turn and then reports that the speaker resumed
- **THEN** the server drops the early decision and waits for the rest of the turn

### Requirement: reporting direct voice actions

Both engines MUST give the next spoken request that reaches the agent a short, bounded note of actions the
call completed on that thread, including any part of the same request it already handled. A failed action
MUST NOT be reported as done. A later prompt MUST NOT repeat the note.

#### Scenario: a change followed by a question

- **WHEN** a voice command opens the diff and the next request asks to zoom in and explain it
- **THEN** the agent gets the request and a single note that the diff opened and the zoom changed

### Requirement: continuing a presentation by voice

With fast routing on, both engines MUST offer Decisions a direct resume only when steps are paused or waiting
on this thread. When Decisions chooses resume with at least 0.5 confidence and no work for the agent, the
call MUST resume once the words are final, without an agent turn. If nothing can resume, or Codex Live
receives a newer request while deciding, the request MUST go to the agent. Ending the call MUST cancel
any pending resume.

#### Scenario: the user resumes after a question

- **WHEN** the user says "go on" with steps still waiting after an interruption
- **THEN** the presentation continues without a separate spoken confirmation

#### Scenario: a question overtakes a request to resume

- **WHEN** Codex Live receives a question while Decisions is still considering "continue"
- **THEN** both requests reach the agent and the presentation stays paused

### Requirement: a Streaming call decides before the text is final

Once the speech provider reports a pause, the server MUST ask Decisions about the words so far, and again
when they change, one question at a time. It MUST NOT do so for mere sounds, or while an earlier request of
the call is not dealt with. The request MUST use that answer if the final text and the call's thread are
still the same, and MUST be asked about as usual otherwise.

#### Scenario: a last word comes late

- **WHEN** the words change after Decisions was asked and before the final text
- **THEN** that answer is dropped and Decisions is asked about the new words

### Requirement: a Stage change before the text is final

Decisions MUST be asked to choose no action for unfinished or hypothetical instructions. A complete request
for an undoable Stage, sidebar or Thread Details change alone MUST take effect on the early answer at once,
except for zooms and resets when a pane can be named. Those, closing, switches, client-only scrolling,
agent work, confirmations and transcript rows MUST wait for the final text. If that text changes, the call
MUST NOT repeat or undo an early change.

#### Scenario: a pause inside a question

- **WHEN** the user pauses after "if I want to zoom in on the"
- **THEN** Decisions should choose no action and the zoom stays the same

#### Scenario: the user zooms in

- **WHEN** one pane is in view, the user says "zoom in" and pauses, and Decisions answers before the final text
- **THEN** the zoom changes at once
- **AND** the call confirms it once, when the final text is there

#### Scenario: a pane named after a pause

- **WHEN** a page and code are in view and the user pauses after "zoom in" before adding "on the code pane"
- **THEN** neither changes at the pause and only the code grows when the words are final

#### Scenario: the final text says more

- **WHEN** the zoom has changed on "zoom in" and the final text is "zoom in and explain it"
- **THEN** the zoom does not change again
- **AND** the thread's agent gets the whole request

### Requirement: a decision never loses a request

When OpenAI is unsure, refuses, fails, sends something unexpected or exceeds the engine's
deadline, the thread's agent MUST get the request as if nothing had been asked. The same MUST happen
when the Stage has changed since OpenAI was asked, or when an empty Stage would cover the chat. The
request MUST also go to the agent when it may ask for more than the Stage, even if that is unlikely.

#### Scenario: OpenAI does not answer in time

- **WHEN** a Codex Live decision exceeds 1,500 ms or Streaming waits 600 ms for a route
- **THEN** the thread's agent gets the request once

#### Scenario: a Streaming call ends while a decision is pending

- **WHEN** a Streaming call hangs up, drops, or is replaced before a route is chosen
- **THEN** the accepted request goes to the thread's agent without waiting for the decision
- **AND** an applied Stage change is never applied again

#### Scenario: nothing is open

- **WHEN** the user says "maximize the code" while the Stage is empty
- **THEN** the thread's agent gets the request, and the chat stays in view

#### Scenario: the Stage changes meanwhile

- **WHEN** the agent opens a file while OpenAI decides on "close that"
- **THEN** nothing closes and the thread's agent gets the request

### Requirement: the end of a Streaming call loses no request

A sentence the user has finished MUST be sent to the thread's agent when a Streaming call hangs up, drops
or is replaced, whether Fast viewport routing is on or off. It MUST arrive ahead of what the next call
sends. The call MAY close after five seconds while delivery continues. When a request could not be sent,
the next call on the thread MUST say so once. An "okay" said over a reply that the call's end cuts off
MUST NOT become a request.

#### Scenario: the user hangs up while a request is on its way

- **WHEN** the user says "Clean up the files" and hangs up before the thread has it
- **THEN** the thread's agent gets it
- **AND** what the user says on the next call comes after it

#### Scenario: the thread cannot take the last request

- **WHEN** sending fails after the call has ended
- **THEN** the next call asks the user to say it again, and the one after that says nothing of it

### Requirement: handoff diagnostics

Codex Live MUST log one `live_voice.handoff.routed` event per handoff at INFO. It includes the
handoff, thread, turn, Decisions status, action, confidence, agent probability, fallback reason
and actual route. It times the decision, Stage application and agent dispatch when they occur.

Streaming MUST log the actual route, recognized action, decision status, elapsed time, and whether an early
answer was used and a change made early, when routing settles, without the spoken words.

#### Scenario: routing times out

- **WHEN** Decisions exceeds its deadline
- **THEN** the routing event reports timeout, agent_only and the dispatched turn
- **AND** it reports no Stage application time

#### Scenario: the call drops after the Stage moves

- **WHEN** a request moves the Stage and starts a turn whose result is delivered on rejoin
- **THEN** one routing event reports both and one completion event reports the answer

### Requirement: Streaming turn diagnostics

When a request on a Streaming call is over, the server MUST log one `streaming_voice.turn` with its thread, model,
delivery and times, and the reason if the user is not known to have heard any of the answer. It MUST NOT log
words.

#### Scenario: the user talks over an answer before it is heard

- **WHEN** the user says something else before the first sound of an answer
- **THEN** the log of that turn says that it was talked over

### Requirement: speech acknowledgement diagnostics

A result MUST produce a correlated `live_voice.handoff.completed` event at INFO with the
outcome and the answering turn's duration, provider, model, effort and service tier when available.
Elapsed time to speech acknowledgement MUST be reported only after the provider confirms
every piece. Neither event MAY contain transcripts, prompts, item paths, credentials,
raw provider responses or errors.

#### Scenario: a spoken result is only partially acknowledged

- **WHEN** the provider takes the first piece but rejects a later piece
- **THEN** the completion event has no speech acknowledgement latency

### Requirement: correlated handoff latency telemetry

The server MUST assign each distinct spoken handoff an opaque ID shared with routing
and completion diagnostics. It MUST emit `live_voice.handoff.telemetry` at INFO when
the handoff settles. The in-memory tracker MUST cap its entries and expire them
automatically. It MUST accept late client observations for five seconds and emit
at most one correlated update when observations were added. Telemetry MUST NOT
delay routing, Stage changes, or speech.

#### Scenario: a late Stage timing arrives

- **WHEN** the owning client reports Stage paint within five seconds of settlement
- **THEN** a correlated update records it alongside the original milestones

### Requirement: backend handoff milestones

Telemetry MUST record receipt, Decisions and direct Stage durations when attempted,
dispatch and queue wait for a newly queued turn, first model output or tool call
relative to run start, tool count and time, and answering turn duration when available.
It MUST prefer provider-reported model, service tier, and tool timing over estimates.
It MUST report the effective provider and resolved effort when available, and distinguish
requested settings from effective settings when known and different.

#### Scenario: a tool runs before the first answer

- **WHEN** a spoken handoff queues a turn and its first model output is a tool call
- **THEN** the telemetry identifies queue wait, the first model event, and tool time separately

### Requirement: handoff responsiveness telemetry

The server MUST record whether a distinct spoken handoff arrived on the same call
while earlier work was in progress. Speech acknowledgement latency MUST be present
only after the provider confirms every piece.

#### Scenario: another spoken handoff arrives while an earlier one is working

- **WHEN** a distinct handoff is received on the same call before the earlier work finishes
- **THEN** the earlier handoff's telemetry reports that it received a follow-up while active

### Requirement: client handoff timing reports

The owning client MAY report timing asynchronously via `liveVoice.reportTiming`.
The server MUST accept only reports matching the handoff and call attempt. Durations
MUST be finite non-negative integers no greater than 3,600,000 ms and correlation IDs
MUST be bounded UUIDs. The client MAY also report whether the microphone stayed ready
while it observed the work. Unobservable or ambiguous milestones MUST be omitted.

#### Scenario: a client observes speech, paint and playback

- **WHEN** the client observes speech stop or microphone quiet and receives the handoff notice
- **THEN** speech-end timing estimates the interval to server receipt using the existing host clock estimate, or to the notice if the receipt time is unavailable
- **AND** Stage paint timing covers the interval from the notice to the first rendered frame of the exact committed revision
- **AND** playback timing covers the interval from acknowledgement receipt to the first observable remote audio onset

#### Scenario: the call moves while it works on a handoff

- **WHEN** a call moves to another thread before a handoff of the earlier thread settles
- **THEN** its client's timing reports still reach that handoff
- **AND** a Stage paint of the thread it moved to is never taken for the earlier thread's, even at the same revision

### Requirement: timing what the agent shows

While the turn of a spoken request runs, the server MUST tell the owning client each Stage revision that
changes what is in view, so that Stage paint is timed for the agent's changes as for direct ones. The Stage
does not record who changed it, so a change the user makes by hand meanwhile counts too. A client MUST
report the first of them that it paints, also when it skips others.

#### Scenario: the agent opens a file

- **WHEN** the turn of a spoken request shows a file on the Stage
- **THEN** the handoff's telemetry has the time until that revision was painted

### Requirement: timing a switch

When a handoff moved the call, the owning client MUST report the time from when it learned of the move to
the first frame that shows the new thread, once and for the handoff that made that very move. It MUST NOT when the thread was already on screen.

#### Scenario: the user switches by voice

- **WHEN** a spoken request moves the call and the app opens the thread
- **THEN** the handoff's telemetry has how long that took

### Requirement: call diagnostics

The server MUST log at INFO how long each interruption of a turn on the Codex thread behind a call took,
and for each call that ends how its speech arrived: turns, pieces, stalls, loops and the longest gap. It
MUST warn at once, and once per turn, when words stall for three seconds or repeat many times. None of
this MAY contain words, payloads or paths.

#### Scenario: the voice loops

- **WHEN** the call says "uh uh uh uh uh uh"
- **THEN** the log has one warning for that turn with the number of repeats and not the word

### Requirement: media diagnostics

Web and desktop MUST report how often the user interrupted a reply, and how many events of each type came
on the provider's data channel. Only an event's own type counts, and client and server MUST each count one
that is not a documented type as unknown.

#### Scenario: an event has an unexpected type

- **WHEN** an event's type, or that of something inside it, is a path
- **THEN** the log counts an unknown event and has no path

### Requirement: Streaming call diagnostics

The client of a Streaming call MUST report each pause of a reply that no words followed: which one of the
call it was, how long it took, and how many times louder than the least that counts as a voice the sound
was. It MUST also report the time from the end of the user's voice to the first sound of a reply. The
server MUST log both as `streaming_voice.client` at INFO. Neither MAY contain audio or words.

#### Scenario: words come late

- **WHEN** a pause has ended and words of the user arrive within three seconds
- **THEN** it is not reported as one without words

### Requirement: Android crash record

The Android app MUST keep a record of the last uncaught exception, native or JavaScript, and then let the
previous handler run. The record MUST have only the exception and cause classes, at most 12 stack frames,
the time, the device model and the Android version. It MUST NOT have the exception's message.

#### Scenario: a call takes the app down

- **WHEN** an audio exception whose message has a path ends the app
- **THEN** the record names the exception and its frames and not the path

### Requirement: crash record frames

A frame MUST be only a function's name and its position in the code. The contract MUST reject a report
with any other frame, and the server MUST NOT log one.

#### Scenario: a frame has a path

- **WHEN** a client reports a crash with a file path or words as a frame
- **THEN** the server rejects the report

### Requirement: showing the crash record

An Android build without expo-updates MUST show the record in Settings until the user clears it, and let
the user copy it. The text around it MUST NOT say that it holds an error message or expires.

#### Scenario: nothing is recorded

- **WHEN** the user opens Diagnostics and the app has not crashed since the record was cleared
- **THEN** it says that no crash is recorded and has nothing to copy or clear

### Requirement: reporting the crash record

A build that shows the record MUST send it to its connected environments, one after the other, until one
confirms that it logged `live_voice.client.crash` at WARN. The app MUST NOT send a record that was
confirmed or cleared, or any while crash reports are turned off. Such a build MUST have the switch for
crash reports in Settings and say there what is sent and where.

#### Scenario: the app reconnects and restarts

- **WHEN** an environment has confirmed a record and the app is opened again
- **THEN** the record is still in Settings and is not sent again

#### Scenario: an older server

- **WHEN** a server that does not know crash records takes the report
- **THEN** the app offers the record to the next environment, or again on its next launch

#### Scenario: the user clears the record while it is sent

- **WHEN** the first environment has not confirmed the record and the user clears it
- **THEN** no other environment gets it

### Requirement: handoff telemetry privacy

Telemetry MUST NEVER contain transcripts, prompts, assistant output, tool input or
output, file paths, credentials, or raw provider errors. Identifiers and metadata
MUST be limited to opaque correlation IDs and privacy-filtered execution attributes.

#### Scenario: a turn uses sensitive content

- **WHEN** a spoken request, tool run or answer contains secrets
- **THEN** neither the telemetry log nor its client update contains the sensitive content

### Requirement: the key for decisions

A key kept in a vault MUST be read again for each request, so a rotated key works at once. The key
and the request MUST NOT be logged.

#### Scenario: the key is rotated during a call

- **WHEN** the vault holds another key than for the last request
- **THEN** the next request uses the new one

### Requirement: a request moves the Stage once

A request MUST move the Stage at most once, also when a later call repeats its result. The call MUST
confirm the change. On rejoin, Streaming MUST repeat a confirmation whose playback has not been
acknowledged. Codex Live MUST repeat a confirmation when the call dropped before it was spoken or
shortly after.

#### Scenario: the call drops as it confirms

- **WHEN** the call drops before the confirmation was heard
- **THEN** the next call confirms the change without making it again or starting a turn

#### Scenario: the call drops after the Stage moved

- **WHEN** a call drops while the agent works on a request that also moved the Stage
- **THEN** the next call says the result
- **AND** the Stage stays as the user has left it since

### Requirement: text while live

Sending a message MUST NOT hold a live call. Plain text typed during a Codex Live call MUST be
saved as a runless thread row and given to the call as something to answer, without a note
that keeps it silent. A message the call did not take MUST NOT be saved and MUST return to the
composer, also when the call moved to another thread before it could take it. A message sent again
after its outcome was lost MUST be saved and said once, also when another call has replaced the one
that took it.

#### Scenario: user types during a call

- **WHEN** the user sends plain text while a Codex Live call is live
- **THEN** the thread shows the message and the call answers it aloud
- **AND** the microphone and speaker stay on

#### Scenario: the call refuses a typed message

- **WHEN** Codex refuses the text and the user sends it again
- **THEN** the thread shows it once

### Requirement: work for the agent during a call

Whatever the call cannot take as speech MUST go to the thread's agent while the call goes on:
attachments, commands, skills, file and context references, and text too long for the call.
Every message while a call is held or after it ended MUST go to the agent too. Plain text typed
during a Codex Live call MUST go to the call, whichever way it is sent, and the composer MUST NOT
offer a separate control for the agent.

#### Scenario: user sends a command during a call

- **WHEN** the user sends a slash command while a call is live
- **THEN** the thread's agent runs it while the call goes on

#### Scenario: user types on hold

- **WHEN** the user sends plain text while the call is on hold
- **THEN** the thread's agent answers it

### Requirement: messages and settings during a streaming call

A streaming call takes no typed text, so every message typed during one MUST go to the thread's agent. The
call MUST start with the run settings that the composer shows at that moment. Later ones MUST reach the
server at once, name their thread, and apply to every spoken request not yet sent to it. They MUST NOT
apply once the call has moved to another thread.

#### Scenario: the user types during a streaming call

- **WHEN** the user sends plain text while a streaming call is live
- **THEN** the thread's agent answers it, and the call goes on

#### Scenario: the user picks stricter permissions during a streaming call

- **WHEN** the user picks stricter permissions in the composer and goes on talking
- **THEN** the next spoken request runs with the stricter permissions

### Requirement: images during a call

A message with an image MUST go to the thread's agent while the call goes on. When its turn
completes, the server MUST have the call speak a short summary of the answer, or give it the
summary as text it may speak when Codex cannot speak updates. The full answer stays in the
thread.

#### Scenario: user shares a screenshot during a call

- **WHEN** a turn whose message has an image completes while a call is live
- **THEN** the call tells the user what the thread found

### Requirement: typed turns as call context

When a turn without an image completes during a call, the server MUST give the call its
prompts and final answer in one piece, marked as context the thread has handled. Long prompts
MUST leave room for the answer. A turn that did not complete, or was undone or cleared by
then, MUST NOT be given. Each message reaches a call at most once, and voice transcripts and
handoffs never this way. A steer that never settles MUST NOT hold back typed turns.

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

The client MUST immediately end its active, held, and connecting calls and release
the microphone when their environment is removed or turned off. It MUST treat them
as ended by the user. A T3 connection loss alone MUST leave the media path running.

#### Scenario: the user removes an environment during a call

- **WHEN** an environment with calls on this client is removed, including during T3 Connect sign-out
- **THEN** the client releases their media without offering recovery
- **AND** calls in other environments keep their current state
- **AND** the server learns that the call ended, and a later call on that thread MAY repeat a recent result

#### Scenario: work finishes while a call is ending

- **WHEN** a subagent or a typed turn finishes while the provider is ending the call
- **THEN** nothing about it is sent to the provider

### Requirement: recovery

WebSocket or media loss MUST surface a recoverable state. A media connection that does not
recover within a short window MUST end the call. After an unexpected drop, the next press
of the thread’s Call button MUST try the previous call ID with the composer’s current
settings. If recovery is unavailable, a Codex Live client MUST try a fresh call while respecting an
active call on another device. A call ended by the user MUST clear its recovery ID.

#### Scenario: a locked phone drops the call

- **WHEN** the media connection drops while the phone is locked and the user later presses Call on the same thread
- **THEN** the client tries to recover the previous call and its unspoken results

#### Scenario: recovery fails

- **WHEN** the server cannot recover the previous call and no other device owns it
- **THEN** the Call action tries a fresh connection

#### Scenario: another device took over while this one was offline

- **WHEN** the user calls again after a drop and another device is on a call on the thread
- **THEN** the server refuses recovery and the other call goes on

#### Scenario: the network is gone when the call drops

- **WHEN** a client loses the network, so it cannot report the drop, and calls again once it is back
- **THEN** the new call speaks a result the last one had just spoken

#### Scenario: permissions are tightened before rejoining

- **WHEN** the user picks stricter permissions in the composer after a call dropped, and calls again
- **THEN** the new call applies the stricter permissions before handing over work, subject to
  newer mode changes on the thread
- **AND** it can report the result of a handoff already sent without running it again
- **AND** an owed handoff on a thread the call left can still apply stricter picked modes,
  subject to newer mode changes on that thread

### Requirement: recovering a streaming call

When the server no longer has the call that a client rejoins, the server MUST begin a fresh one on the
thread. The client MUST NOT begin one by itself after a rejoin was refused or failed. It MUST show why, and
MUST try the same call again at the next press of Call. The agent of a request from before the drop MUST
be able to use the rejoined call as it could the lost one.

#### Scenario: another device has the call

- **WHEN** the server refuses to rejoin because another device is on a call on the thread
- **THEN** the client says so and starts nothing, and the other call goes on

#### Scenario: the agent presents after a drop

- **WHEN** an agent presents its answer to a request that was spoken before the call dropped and was rejoined
- **THEN** the rejoined call speaks the steps

### Requirement: a streaming call that comes back by itself

When a connected streaming call loses its connection and nobody ended it, the client MUST rejoin it by
itself, for at most 35 seconds. Meanwhile it MUST show the call as reconnecting, keep the microphone open,
offer End, and stop what the call was saying. Hold and muted replies MUST stay. It MUST stop trying once the
call is ended or refused. If the call does not come back, it MUST say that the call dropped.

#### Scenario: a phone changes networks

- **WHEN** a streaming call loses its network for a few seconds, also behind a locked screen
- **THEN** the call goes on by itself over the same microphone, and says again what was not heard whole
  unless a newer request overtook it

#### Scenario: the network stays away

- **WHEN** the call cannot be rejoined within 35 seconds
- **THEN** the call ends as dropped, and the next press of Call rejoins it

#### Scenario: another device takes the call meanwhile

- **WHEN** the server refuses the rejoin because the thread is on a call on another device
- **THEN** the client says so and does not try again

### Requirement: noticing a lost streaming call

A streaming call MUST NOT depend on T3's own connection to go on or to come back. When that one is lost, and
once it is back, the client MUST ask the server on the call's connection whether it is there, and MUST take
that one for lost only when no answer comes. Otherwise it MUST NOT ask. The server MUST take back a client
that lost its connection again before it heard of the rejoined call.

#### Scenario: a network that is gone without a word

- **WHEN** the network disappears without closing the call's connection, and T3 finds its own one lost
- **THEN** the call reconnects

#### Scenario: only T3's own connection is lost

- **WHEN** T3's connection is lost during a quiet moment of a call whose own connection is fine
- **THEN** the call goes on, and nothing that is said is lost

### Requirement: settings of a call that comes back by itself

A streaming call that comes back by itself MUST NOT count as a pick of run settings. What was set in the
thread meanwhile MUST stay, and what was last picked for the call MUST go on to count from when it was
picked. What the user changes in the composer meanwhile MUST reach the server once the call is back, also
if they changed it before anyone noticed the loss.

#### Scenario: permissions are tightened on another device while a call is away

- **WHEN** the user makes the thread stricter on another device, and the call then comes back by itself
- **THEN** the next spoken request runs with the stricter permissions, whatever this device's composer shows

#### Scenario: a model that no thread knows of yet

- **WHEN** a call is lost after a model was picked for it and before anything was asked
- **THEN** the next spoken request on the call that came back runs on that model

### Requirement: recovering a call that moved

A call that had moved MUST be recovered on the thread it moved to, also by a client that missed the
move, and MUST NOT leave a second call behind.

#### Scenario: a client that missed the move calls again

- **WHEN** a call moved while its client was away, and the user presses Call on the thread it left
- **THEN** the new call replaces the lost one on the thread it had moved to
- **AND** the client shows that thread

#### Scenario: the thread it moved to is on another call

- **WHEN** the user rejoins such a call while another call is on the thread it had moved to
- **THEN** the server refuses, and starts no call on the thread the lost one left

### Requirement: calls on Android outlive the screen

The Android app MUST run a call in a foreground service of the microphone type, so the call goes
on while the phone is locked or shows another app. The service MUST start only from the user's
own action in the app and end with the call.

#### Scenario: the phone is locked during a call

- **WHEN** the user locks the phone while a call is live
- **THEN** both sides still hear each other
- **AND** the user can mute or end the call from the lock screen

#### Scenario: the user removes the app from the recent apps

- **WHEN** the user swipes the app away during a call
- **THEN** the call ends as one the user ended

### Requirement: the dock of a call on Android

The Android app MUST keep the controls of a call in one dock below every page. The dock MUST have room of its
own, so that it covers nothing and nothing in the window covers it. Its lowest row MUST be Mute, Captions,
Replies and End. These MUST never move, change places or go. One that cannot be used MUST be dimmed where it
is. End MUST work in every state. The dock MUST NOT offer to hold a call. The open controls MUST be equally high
in every view and in every state of the call.

#### Scenario: a call connects

- **WHEN** the call is still connecting
- **THEN** End is where it always is and ends it

#### Scenario: a call on Codex Live

- **WHEN** a call cannot mute its replies
- **THEN** Replies is dimmed between Captions and End

#### Scenario: a view without captions

- **WHEN** the user is in the chat or away from the call's thread
- **THEN** Captions is dimmed in its place, and screen readers hear that only the call and the Stage show them

### Requirement: Mute shows the speech on Android

While a call hears the user or talks, Mute MUST have the colour of speech, and fill from below with the level of
the microphone. While the agent works it MUST have the look of the other buttons, and still show the level. Muted
MUST look as it does without speech. Nothing may move in it while nobody speaks. It MUST keep its meaning, with one
exception: while a call is held, Resume has its place.

#### Scenario: a request during a call

- **WHEN** the user asks for something, the agent works on it, and the call tells the result
- **THEN** Mute is blue, then plain, then blue again
- **AND** neither it nor any other button moves

### Requirement: the way back to a held call on Android

On Android, only a phone call or another app that takes the sound holds a call. Resume MUST then have the place of
Mute, in the look of the other buttons, and in the notification. Nothing else in the open controls may change. The
Call view and the screen reader's name of Resume MUST tell the reason. The call MUST NOT resume by itself once the
sound is free, since that would open the microphone without a press.

#### Scenario: a phone call is over

- **WHEN** the user takes a phone call during a call and hangs up
- **THEN** Resume is in Mute's place in every view and in the notification, and nobody is heard until the user
  presses it

#### Scenario: a muted microphone survives the pause

- **WHEN** the microphone was muted before the phone call, and the user presses Resume
- **THEN** Unmute is in its place, and the microphone is still muted

#### Scenario: a pause while the controls are put away

- **WHEN** the call pauses while only the strip is there, or while the user types
- **THEN** the strip says Paused where it says Listening, with the microphone grey and its level still
- **AND** a tap opens the controls with Resume

#### Scenario: the other app still has the sound

- **WHEN** the user presses Resume during the phone call
- **THEN** the call stays held, and the app says that another app uses the sound

### Requirement: three views of a call on Android

A call MUST open in a view of its own with the thread's title, project, agent and model, the microphone's
level, what is going on, and the last words in large type that scrolls. The dock MUST switch between Call,
Stage and Chat by symbols that screen readers can name. Something new on the Stage MUST bring it to the front.
Closing it MUST lead back to the view before. Back MUST go from the Stage to that view and from Call to Chat,
and MUST never end the call.

#### Scenario: the agent shows a file during a call

- **WHEN** the agent opens a file on the Stage while the user is in the Call view
- **THEN** the Stage takes the page, with the dock below it
- **AND** Back returns to the Call view

#### Scenario: an answer that takes its time

- **WHEN** an answer starts long after the question, or the call is held in the middle of it, or the user looks
  at the chat
- **THEN** the Call view has the question above the answer until something new is said

#### Scenario: a long answer in the Call view

- **WHEN** the words scroll in the Call view
- **THEN** the call's state keeps its distance from them

#### Scenario: nothing is on the Stage

- **WHEN** the thread has nothing on its Stage
- **THEN** the Stage's symbol is dimmed in its place

### Requirement: the dock makes room for the page

In every view of a call, a tap on the handle above the controls or a swipe down MUST put them away, so that only
the strip is left. A tap on that or a swipe up MUST bring them back. A call MUST start with them open, and the
user's choice MUST hold for all three views until the call ends. Neither time nor a touch on the page may change
it. While the user types, the strip alone MUST lie between the composer and the keyboard.

#### Scenario: from one view to the next

- **WHEN** the user puts the controls away in the chat and goes to the Call view and to the Stage
- **THEN** both have only the strip, and the words of the Call view use the room

#### Scenario: the user types during a call

- **WHEN** the keyboard opens in the chat while the controls are open
- **THEN** only the strip is left, directly above the keyboard and below the composer
- **AND** the controls are back once the keyboard is gone

#### Scenario: a state that Mute cannot show

- **WHEN** the call connects, reconnects or ends, or has worked for ten seconds, while the controls are open
- **THEN** the handle's row says so beside the handle, and nothing moves
- **AND** in the Call view, which says it itself, the row stays empty and screen readers hear it once
- **AND** the row is empty in all other states

#### Scenario: a tap on the Stage

- **WHEN** the user taps a fold, a page or a diagram on the Stage
- **THEN** the dock stays as it is

### Requirement: the Stage during a call on Android

During a call, the Stage's page on Android MUST have no bar at its top. From top to bottom it MUST have a
diagram's zoom buttons, the item, the captions, the tabs and the call's controls. The tabs MUST be 48 dp high to
the touch, 40 dp right above the handle, and stay where they are while captions come and go. An item alone MUST have its name in their place, a
diagram beside its zoom buttons. A Stage beside the thread, and one without a call, MUST keep its bar and its
tabs at the top.

#### Scenario: the agent goes to another item

- **WHEN** the agent shows an item whose tab is out of view
- **THEN** its tab comes into view, so that the name of what the user looks at is there

#### Scenario: leaving the Stage

- **WHEN** the user goes back, or picks another view in the call's controls, also with a screen reader
- **THEN** the Stage closes

#### Scenario: a screen whose density is no whole number

- **WHEN** captions lie over code on a phone with 2.625 pixels per dp
- **THEN** no row of the code shows between the captions and what is below them

### Requirement: the strip of a call on Android

The strip is there while the controls are put away. It MUST have the microphone, its level and what is going on
together in the middle of the window while the call listens, and the arrow at the edge. The microphone and the
level MUST keep their places while the words change. Muted, held and reconnecting MUST be plain in it, as MUST a
request in the chat, a child agent's too, while the chat is out of view.

#### Scenario: a turn of the call

- **WHEN** a call listens, works for a while and speaks, also in a language with longer words
- **THEN** only the words change, and they begin at the same place

#### Scenario: an agent asks for approval while the Stage is up

- **WHEN** the call's agent or one of its child agents asks for approval
- **THEN** the strip has a dot, and screen readers hear that the chat is waiting

### Requirement: a call away from its thread on Android

Away from the call's thread, the strip MUST stay at the bottom, above the tab bar. A tap or a swipe up MUST open
the controls there, without leaving the page, so that Mute and End are in reach on a page that asks before it is
left. They take the tab bar's place, and close behind the user. Call and Chat in them MUST lead back to the
thread.

#### Scenario: the user looks something up in Settings

- **WHEN** a call is on and the user opens Settings
- **THEN** the strip lies above the tab bar and still says whether the microphone is muted

#### Scenario: a page with changes that are not saved

- **WHEN** the user taps the strip on such a page
- **THEN** the controls open below it, and nothing asks about the changes

### Requirement: streaming calls on Android

A Streaming call from the Android app MUST use the same service, notification, audio focus and headsets as
one on Codex Live. The app MUST record, play and time the audio in native code, and MUST tell voices and
heard replies by the same rules as the web. What follows the call MUST go on while the phone is locked,
its timers too.

#### Scenario: a noise while the phone is locked

- **WHEN** a noise pauses a reply behind a locked screen, and no words follow it
- **THEN** the reply goes on by itself, as it does with the screen on

#### Scenario: a call ends behind a locked screen

- **WHEN** the user ends a streaming call from the lock screen and the server does not confirm it
- **THEN** the app closes the connection within a few seconds, and then runs no timers for the call anymore

#### Scenario: a streaming call is held on Android

- **WHEN** a phone call or another app takes the sound of a streaming call
- **THEN** the phone's microphone is released, and the server hears silence until the call resumes

#### Scenario: the microphone or the speaker stops working

- **WHEN** the phone's audio fails during a streaming call
- **THEN** the call ends, and the app says that the microphone or speaker stopped working

### Requirement: Android media that fails

When the native media connection fails, or the system or another app stops a call that was still
connecting, the app MUST report the call to the server as dropped, not as ended by the user. When
another app takes the audio of a live call, the call MUST go on hold and stay connected.

#### Scenario: the connection is lost while the phone is locked

- **WHEN** the media connection does not come back within the short window
- **THEN** the server learns that the call dropped
- **AND** the thread’s Call button can recover it

#### Scenario: a phone call comes in

- **WHEN** another app takes the audio during a live call
- **THEN** the call is held until the user resumes it

### Requirement: Android call entry point

The Android app MUST offer Call on an existing thread. Everything typed during
a call MUST go to the thread’s agent.

#### Scenario: a user types during a call on Android

- **WHEN** the user sends a typed prompt with a call active
- **THEN** the thread’s agent receives the prompt
