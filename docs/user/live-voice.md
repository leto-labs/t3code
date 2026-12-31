# Live voice

Talk about a thread and hear replies aloud. Codex Live and the experimental Streaming engine are both available on web, desktop and Android.

## Start a call

Press **Call** beside the microphone in the composer. In a narrow window and on Android it shows only a phone. The microphone itself doesn't call: it [writes what you say](./voice-input.md) into your message. If **Call** is dimmed, point at it, or press it on Android, to see why. With Codex Live, the environment needs a Codex account signed in with ChatGPT. On a new thread, the call sets up the workspace first.

What you both say is saved in the thread once. When you ask for work, your words become the message the agent answers, with the model and permissions the composer shows. The call tells you the result, even while your phone is locked. In a phone's browser that works as long as the phone keeps the call itself alive. The Android app keeps it going, see [On Android](#on-android).

On web and desktop, starting a second call on the same environment puts the first one on hold: it stays connected, but doesn't hear you and is silent. Press **On hold** in the first call to go on with it, which holds the other one. A new call on the same thread takes over the previous call on that thread.

**Mute microphone** keeps the call from hearing you, while it goes on speaking and you can still type. Use it when people around you talk. It stays muted until you turn it back on, also after another call or when the call moves to another thread. A new call starts with the microphone on. On Android, press **Mute** in the call's controls or in its notification.

**Mute replies** turns the voice of the replies off and on during a Streaming call. The call still hears you, and its answers appear in the thread and in the [captions over the Stage](#use-the-stage-during-a-call) as fast as the agent writes them. A long answer goes on at a pace you can read, and the last one stays until you speak again. No speech is made of them, so they cost nothing. The voice is back with the next reply after you turn it on. T3 Code keeps your choice on this device. Codex Live calls always speak.

During a call, one small pill above the composer shows your microphone, with how loud it is, and what the call is doing, and has all of its buttons. Press the microphone to mute it. The pill says **Working** and for how long while T3 works on what you asked, and **Speaking** while you hear a reply, or **Answering** while a muted one goes on. On Android, the Call view shows the same, and so does the strip at the bottom while the call's controls are put away. In the controls, **Mute** is blue while the call hears you or speaks, and fills as your voice gets louder.

For more room, press **Hide composer** in the pill. What you typed stays, and the composer is back when you press **Show composer**, just start typing, or end the call. It also comes back when the agent needs an answer from you. You can choose a shortcut for it, **Composer: Show or Hide During a Call**, in **Settings → Keybindings**. In a narrow window, some buttons are behind **⋯**.

To present without the pill, press **Hide call controls** at its end, or `mod+alt+v`. Only a small mark stays in its place, which shows whether your microphone is on or muted, or the call is on hold. Point at it to see the pill for a moment, or press it to bring the pill back. The pill also comes back when the agent needs an answer from you or the connection is lost, and for your next call.

To interrupt the call, just start talking. It goes silent right away and stays silent for the rest of that reply. You hear it again with its next one. Saying “okay” or “mm-hmm” doesn't interrupt it, though the sound can drop for a moment. On a Streaming call, a short noise such as a cough or a key press only makes the reply quieter for a moment.

On a Streaming call, if another request reaches the agent while an answer is waiting to play, the call skips that answer. Its full text stays in the chat. The agent knows you missed it and keeps working. You still hear later results. If the call handles your request on its own, such as zooming in, the waiting answer still plays.

The call keeps spoken answers short. When there is more, it says so, and the thread has the full answer.

When a task that the agent handed off is finished, a Streaming call tells you the result once nobody is talking. If several finish while the call is busy, you hear the latest, and the thread has them all.

## Choose the model for calls

Calls run on the model of their thread. To always talk to the same one, such as a fast model with low reasoning, choose it in **Settings → Voice → Call coding agent**. When a call starts, T3 Code selects it in the thread, and the composer shows it. On a Codex Live call, that happens when you first speak. If the call goes on in another thread, the first thing you ask there brings the model along. The thread keeps it after the call.

While an agent works, what you say joins its turn, on the model it already runs on. So you can ask “How is it going?” at any time and don't wait for the turn to end. Your next request after that turn brings the model for calls.

You can pick another model in the composer at any time, also during the call. That one counts for the thread until the call ends. A running turn finishes on the model it started with. You can't switch models by voice.

If the model can't be used, for example because its provider is turned off, the thread tells you and the call goes on with the thread's own model.

If the model hits a rate limit, pick another one in the composer, then repeat your request.

During a call, its thread stays at the top of your active threads, also while its agent works. A pinned thread stays where you pinned it, and a thread in a group stays with its group. Suggested prompts are back once the call ends.

## Switch threads during a call

One call can take you through all your work. Say “Switch to the Markets RS thread” and the call goes on there, in any project of the same environment. T3 Code opens that thread with its Stage, and what you ask for next runs there.

Name a thread by its title or its project, which means its most recent thread. Say “Switch back” to return to the thread you came from. You can't switch to a thread that is on another call.

You can ask for everything at once, such as “Switch to Markets RS and check the fees.” The agent of the thread you switch to does the work.

With **Fast viewport routing** on, the call switches threads at once, among your most recent ones that aren't settled. When it's off, or when it's not clear what you mean, the thread’s agent gets your request and can move the call itself.

Each thread keeps its own permissions, and its own model unless you set a **Call coding agent**. What you picked in the composer for one thread doesn't apply to the next.

Some agents, such as Claude, can't change permissions while they work. If you pick stricter ones during a turn, the call tells you so when you next ask for something, and doesn't send it. Stop the turn or wait for it to end, then ask again.

Work you started before the switch goes on in its own thread. When it finishes, the call tells you the result and which thread it is from.

During a long Codex Live call, say “Refresh context from this thread” to have the call catch up on the thread and what is on its Stage.

## If a call drops

A Streaming call that loses its connection, such as on the way from Wi-Fi to mobile data, tries to come back by itself for up to 35 seconds. It shows **Connecting** meanwhile and doesn't hear you, so say again what you said in that time. What you muted stays muted, a call on hold stays on hold, and an answer that was cut off is read again. Press **End call** to stop it.

If the call has dropped, press **Call** on the same thread. T3 tries to recover the previous call and read any result you missed.

## On Android

A call opens in a view of its own, with the last words in large type. **Mute**, **Captions**, **Replies** and **End** are always at the bottom. The three symbols above them switch between the call, the Stage and the chat. Tap the handle above the controls or swipe down to put them away. A thin strip stays and shows your microphone and what the call is doing. Tap it or swipe up to bring the controls back. T3 Code keeps your choice until the call ends. An orange dot on the strip or on the chat's symbol means that a request waits for you in the chat. The strip opens the same controls anywhere else in T3 Code, where the phone symbol takes you back to the call. Going back never ends it.

A call goes on when you lock the phone or switch to another app. Its notification shows the thread you talk about, whether your microphone is on, and how long the call has lasted. It has buttons to hang up, to **Mute** and **Unmute** your microphone and, on a Streaming call, to **Silence** the replies and let them **Speak** again, also on the lock screen. If you hide sensitive notifications on the lock screen in Android's settings, it shows **Voice call** there instead of the thread's name, and Android asks you to unlock before it shows the buttons. Swiping T3 Code away from your recent apps ends the call.

When a phone call or another app takes the sound, the call pauses. It stays connected, but doesn't hear you. Press **Resume** once you are done. Until then it has the place of **Mute** in the call's controls and in the notification. It never comes back by itself, so your microphone doesn't open without you. A Streaming call that loses its connection comes back by itself, also while the phone is locked, and the notification says **Reconnecting** until then. If it disconnects, open its thread and press **Call** again.

A few things differ from web and desktop:

- You can be on one call at a time.
- Send a new thread's first message before you call from it.
- What you type goes to the thread's agent, not to the call.

## Type during a Codex Live call

On web and desktop:

- **Plain text** goes to the call, which answers aloud.
- **Images, files, `@` mentions, skills and commands** go to the thread's agent, and so does text too long to say. The call goes on, and tells you briefly what the agent found in an image.

While a call is on hold, and after it ends, everything you send goes to the agent.

## Use the Stage during a call

Ask the call to show a file, highlight a range, or open a diff. On web and desktop, a wide Stage can show up to 16 panes in up to four rows. On narrow windows and on Android, the Stage covers the chat, and its tabs switch between items in a single pane. In a browser, press **Chat** to go back to the chat. The pill stays at the bottom. On Android, tap **Stage** to open existing items. During a call, a phone gives the item the whole screen, with the tabs right above the call's controls. Go back or pick another symbol there to leave the Stage. A tablet or an unfolded phone shows the items beside the chat where there is room. Closing the Stage keeps it open on your other devices. On web and desktop, select lines in a file before asking a question about them.

Ask the call to walk you through something, such as a design, a change or a document. The agent can then present it step by step, and each diagram, file or diff appears as the call talks about it. On a wide Stage, it can change several panes at once: ask “Walk me through the architecture and show the code for each part” to see each part of a diagram marked beside its code. Interrupt at any time with a question, then say “keep going” to continue from the step you interrupted. If the call ended in the middle, call again within 15 minutes and say the same.

You can click a pane, zoom, resize or unfold lines while the call talks. The presentation stops when you open, close or move something on the Stage, bring another tab to the front, or switch between the split view, the full Stage and the chat.

The chat keeps the steps you heard, each once. If you stopped a presentation, the last of them says how far it got, such as “Stopped during step 2 of 5”, until you continue. What the presentation highlighted goes away when it stops, and comes back when you continue.

An agent can also prepare a presentation before you call. Start a call on its thread and ask to hear it. With **Fast viewport routing** on, say “continue” or “go on” to play waiting steps without starting another agent turn.

Ask to maximize the Stage to give the open items the workspace. On web and desktop, the pill floats over the lower edge of the Stage, and so does **Call** before a call. Scroll to the end of a file, a diff or a diagram to bring its last lines above the pill. While the Stage hides the chat, captions over the Stage show the last lines of what you and the call say. They go away a few seconds after the last word, except a muted reply. On web and desktop, the pill grows with the Stage's zoom, so people can see it from a projector. On a phone it keeps its size. Press **Show chat** to return to the split view. Say it in your own words, such as “hide the sidebar”, “half and half”, “zoom in” or “scroll down”. “Hide this diagram” puts the Stage out of view and keeps it open, and on a phone “show the chat” does the same. “Close this” closes what you are looking at. On web and desktop, “scroll down” and “scroll up” move a file, diff, table, page or diagram by about one screen. Ask for a new version of a page made with an older T3 Code to scroll it this way. If two windows show the thread, only the one where you opened it last scrolls, except for files. With **Fast viewport routing** on, these changes don't wait for the agent.

### Change and move the captions

On web and desktop, press **Captions** in the pill, or open **Settings → Voice**, to turn captions off or make them **Normal**, **Large** or **Very large**. Large captions can be read from about five metres on a 100 inch picture. Very large ones are for a projector in a big room.

Drag the captions to where they cover nothing you need. You can also press Tab until they have the focus, then the arrow keys. Double-click them to move them back to the bottom, or press **Captions** and then **Move back**. T3 Code keeps the size and the place on this device.

On Android, captions stay at the end of the Stage. Press **Captions** in the call's controls to make them large or turn them off. The chat has no captions, so the button is dimmed there.

At the bottom, captions can cover the end of what the Stage shows. Scroll on to bring the last lines of a file, diff or diagram above them. Move them away from the end of a page or a table.

### Zoom and move a diagram

Use **−** and **+** at the top of a diagram, page, file or diff, or press the percentage to go back to 100%. They change only their own pane. At 100%, a page shows them when you point at it, and so does the header of a file beside other panes. At any other size they always show. On Android, only diagrams have them. Say “make it bigger” to zoom all panes together. In a browser and on desktop, pinch a diagram, or hold Ctrl or Cmd and turn the mouse wheel. Drag or scroll to move around. Press **Fit diagram** to see all of it. It keeps fitting when the pane changes size, until you move or zoom it. Captions that change leave its size alone. Press **Fit diagram** again to fit it above them. Press **Expand diagram** to see it in full screen. When the call highlights a part you can't see, the diagram moves there, unless you are moving it yourself.

Whatever you open in a pane gets that pane's size, until the pane closes. Zooming all panes gives them one size again.

The zoom is the same on all your devices, and on web and desktop it also sizes pages and the text of files and diffs on the Stage, with the label of what is highlighted. A larger page wraps to fit, and you scroll to its end as before.

## Settings

Open **Settings → Voice → Live voice** to turn calls off or choose:

- **Call engine**: **Codex Live** is the default. Choose **Streaming (experimental)** to hear the thread’s selected model reply as it writes. Save an ElevenLabs or OpenAI API key under **Settings → Voice → Voice API keys** on that environment first. The choice applies to calls from every device. An Android app that is too old for it uses Codex Live and says so there.
- **Call coding agent**: The model that does the work you ask for, not the voice you talk to. **Same as the thread** leaves each thread on its own model. See [Choose the model for calls](#choose-the-model-for-calls).
- **Streaming speech** sets which provider transcribes you and speaks replies. **Automatic** uses the provider with a saved key and picks ElevenLabs when both keys are saved. Choose **OpenAI** or **ElevenLabs** to use that provider for the entire call. Provider changes apply when you start a call.
- **Language** (web and desktop) or **Spoken language** (Android) is what you speak on Streaming calls. Choose it if you talk to T3 Code in one language, so that the first words aren't taken for another. Keep **Automatic** if you mix languages. A change counts from your next call. The choice stays on this device and also applies to dictation on an environment. Codex Live recognizes the language itself.
- **Fast viewport routing (gpt-6-luna)** lets both engines change the Stage, the sidebar or the thread without starting an agent turn. It sends the request, Stage context and the names of recent threads and projects to OpenAI’s Decisions API and uses the environment’s saved OpenAI API key, even when ElevenLabs handles Streaming speech. If the route is unclear or you ask for other work too, the thread’s agent gets your request.
- **Voice API keys** is where you add, replace or remove the environment’s ElevenLabs and OpenAI keys. Each row says what uses the key: Streaming speech, Fast viewport routing, or dictation and read aloud on this device. A feature that needs a missing key says so on its own row.

Codex Live also has these settings:

- **Account**: **Automatic** prefers a Codex Auto pool and uses the account with the most room left. To see which account it picked, point at what the call is doing in its pill, or on Android open the Call view.
- **Account voice**: Shows the voice you hear. Codex takes it from the ChatGPT account the call runs on, so change it in ChatGPT, then start a new call. If the accounts a call can use have different voices, the settings list each one so you can align them. A green dot marks the seat in use.
- **Requested model**: Leave it on **Codex default** unless you want to try another one. Codex does not say which model it ends up using.
