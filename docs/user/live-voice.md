# Live voice

Talk about a thread and hear replies aloud. Codex Live and the experimental Streaming engine are both available on web, desktop and Android.

## Start a call

Press the phone button beside the microphone in the composer. With Codex Live, the environment needs a Codex account signed in with ChatGPT. On a new thread, the call sets up the workspace first.

What you both say is saved in the thread once. When you ask for work, your words become the message the agent answers, with the model and permissions the composer shows. The call tells you the result, even while your phone is locked. In a phone's browser that works as long as the phone keeps the call itself alive. The Android app keeps it going, see [On Android](#on-android).

**Hold** mutes your microphone and the call’s audio while keeping it connected. Press **On hold** to turn the microphone and the sound back on. Starting a second call on the same environment holds the first one. A new call on the same thread takes over the previous call on that thread.

**Mute microphone** keeps the call from hearing you, while it goes on speaking and you can still type. Use it when people around you talk. It stays muted until you turn it back on, also after a hold or when the call moves to another thread. A new call starts with the microphone on. On Android, press the microphone at the start of the call bar.

**Mute replies** turns the voice of the replies off and on during a Streaming call. The call still hears you, and its answers appear in the thread and in the [captions over the Stage](#use-the-stage-during-a-call) as fast as the agent writes them. A long answer goes on at a pace you can read, and the last one stays until you speak again. No speech is made of them, so they cost nothing. The voice is back with the next reply after you turn it on. T3 Code keeps your choice on this device. Codex Live calls always speak.

The status above the composer shows your microphone, with how loud it is, and beside it what the call is doing. It says **Working** and for how long while T3 works on what you asked, and **Speaking** while you hear a reply, or **Answering** while a muted one goes on. On Android, the bar at the top shows the same and has the buttons for the call.

To interrupt the call, just start talking. It goes silent right away and stays silent for the rest of that reply. You hear it again with its next one. Saying “okay” or “mm-hmm” doesn't interrupt it, though the sound can drop for a moment. On a Streaming call, a short noise such as a cough or a key press only makes the reply quieter for a moment.

The call keeps spoken answers short. When there is more, it says so, and the thread has the full answer.

When a task that the agent handed off is finished, a Streaming call tells you the result once nobody is talking. If several finish while the call is busy, you hear the latest, and the thread has them all.

## Switch models during a call

Say it in your own words, such as “Switch to Claude Sonnet” or “Use Sol on high.” The call tells you which model it's on now, and which setting you asked for that model doesn't have. Hidden and legacy models can only be picked in the composer.

The call and any running turn continue. The composer on the device you're calling from shows the new model, and the next spoken or typed request to the agent uses it. The thread keeps its permissions and interaction mode.

You can also ask the agent to adjust the current model’s settings, such as “Switch the text agent to low reasoning.”

If the model hits a rate limit, switch to another one, then repeat your request.

During a call, its thread stays at the top of your active threads, also while its agent works. A pinned thread stays where you pinned it, and a thread in a group stays with its group. Suggested prompts are back once the call ends.

## Switch threads during a call

One call can take you through all your work. Say “Switch to the Markets RS thread” and the call goes on there, in any project of the same environment. T3 Code opens that thread with its Stage, and what you ask for next runs there.

Name a thread by its title or its project, which means its most recent thread. Say “Switch back” to return to the thread you came from. You can't switch to a thread that is on another call.

You can ask for everything at once, such as “Switch to Markets RS, use Opus there and check the fees.” The agent of the thread you switch to does the work.

With **Fast viewport routing** on, the call switches threads and models at once, among your most recent threads that aren't settled. When it's off, or when it's not clear what you mean, the thread’s agent gets your request and can move the call or change the model itself.

Each thread keeps its own model and permissions. What you picked for one thread doesn't apply to the next.

Some agents, such as Claude, can't change permissions while they work. If you pick stricter ones during a turn, the call tells you so when you next ask for something, and doesn't send it. Stop the turn or wait for it to end, then ask again.

Work you started before the switch goes on in its own thread. When it finishes, the call tells you the result and which thread it is from.

During a long Codex Live call, say “Refresh context from this thread” to have the call catch up on the thread and what is on its Stage.

## If a call drops

A Streaming call that loses its connection, such as on the way from Wi-Fi to mobile data, tries to come back by itself for up to 35 seconds. It shows **Connecting** meanwhile and doesn't hear you, so say again what you said in that time. Hold and **Mute replies** stay as they are, and an answer that was cut off is read again. Press **End call** to stop it.

If the call has dropped, press **Call** on the same thread. T3 tries to recover the previous call and read any result you missed.

## On Android

A call goes on when you lock the phone or switch to another app. Its notification has **Hold**, **Resume** and **End call**, also on the lock screen, and a bar at the top of T3 Code shows the call from every screen. Swiping T3 Code away from your recent apps ends the call.

When a phone call or another app takes the audio, the call goes on hold until you press **On hold** in the app or **Resume** in the notification. A Streaming call that loses its connection comes back by itself, also while the phone is locked, and the notification says **Reconnecting** until then. If it disconnects, open its thread and press **Call** again.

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

Ask the call to show a file, highlight a range, or open a diff. On web and desktop, a wide Stage can show up to 16 panes in up to four rows. On narrow windows and on Android, the Stage covers the chat, and its tabs switch between items in a single pane. In a browser, press **Chat** to go back to the chat. The call controls stay at the bottom. On Android, tap **Stage** to open existing items. Closing the sheet keeps the Stage open on your other devices. On web and desktop, select lines in a file before asking a question about them.

Ask the call to walk you through something, such as a design, a change or a document. The agent can then present it step by step, and each diagram, file or diff appears as the call talks about it. On a wide Stage, it can change several panes at once: ask “Walk me through the architecture and show the code for each part” to see each part of a diagram marked beside its code. Interrupt at any time with a question, then say “keep going” to continue from the step you interrupted. If the call ended in the middle, call again within 15 minutes and say the same.

You can click a pane, zoom, resize or unfold lines while the call talks. The presentation stops when you open, close or move something on the Stage, bring another tab to the front, or switch between the split view, the full Stage and the chat.

The chat keeps the steps you heard, each once. If you stopped a presentation, the last of them says how far it got, such as “Stopped during step 2 of 5”, until you continue. What the presentation highlighted goes away when it stops, and comes back when you continue.

An agent can also prepare a presentation before you call. Start a call on its thread and ask to hear it. With **Fast viewport routing** on, say “continue” or “go on” to play waiting steps without starting another agent turn.

Ask to maximize the Stage to give the open items the workspace. On web and desktop, the call controls sit in a strip below the Stage, and so does the phone button before a call. While the Stage hides the chat, the last two lines of what you and the call say appear beside the controls. In a narrow window or on a phone, they appear over the end of the Stage. They go away a few seconds after the last word, except a muted reply. On web and desktop, the controls and these lines grow with the Stage's zoom, so people can read them from a projector. On a phone they keep their size. For a room, turn on **Large captions** beside the controls: the last three lines then float over the end of the Stage, large enough to read from about five metres on a 100 inch picture. T3 Code keeps your choice on this device. Press **Show chat** to return to the split view. Say it in your own words, such as “hide the sidebar”, “half and half”, “zoom in” or “scroll down”. “Hide this diagram” puts the Stage out of view and keeps it open, and on a phone “show the chat” does the same. “Close this” closes what you are looking at. On web and desktop, “scroll down” and “scroll up” move a file, diff, table, page or diagram by about one screen. Ask for a new version of a page made with an older T3 Code to scroll it this way. If two windows show the thread, only the one where you opened it last scrolls, except for files. With **Fast viewport routing** on, these changes don't wait for the agent.

### Zoom and move a diagram

Use **−** and **+** at the top of a diagram, page, file or diff, or press the percentage to go back to the normal size. On a page they appear when you point at it. You can also say “make it bigger”. In a browser and on desktop, pinch a diagram, or hold Ctrl or Cmd and turn the mouse wheel. Drag or scroll to move around. When the call highlights a part you can't see, the diagram moves there, unless you are moving it yourself.

The zoom is the same on all your devices, and on web and desktop it also sizes pages and the text of files and diffs on the Stage, with the label of what is highlighted. A larger page wraps to fit, and you scroll to its end as before.

## Settings

Open **Settings → Voice → Live voice** to turn calls off or choose:

- **Call engine**: **Codex Live** is the default. Choose **Streaming (experimental)** to hear the thread’s selected model reply as it writes. Save an ElevenLabs or OpenAI API key in **Settings → Voice** on that environment first. The choice applies to calls from every device. An Android app that is too old for it uses Codex Live and says so there.
- **Streaming speech** sets which provider transcribes you and speaks replies. **Automatic** uses the provider with a saved key and picks ElevenLabs when both keys are saved. Choose **OpenAI** or **ElevenLabs** to use that provider for the entire call. On web and desktop, use the key button on the row to add or replace its key. Provider changes apply when you start a call.
- **Fast viewport routing (gpt-6-luna)** lets both engines change the Stage, the sidebar, the thread or the model without starting an agent turn. It sends the request, Stage context and the names of recent threads, projects and models to OpenAI’s Decisions API and uses the environment’s saved OpenAI API key, even when ElevenLabs handles Streaming speech. If the route is unclear or you ask for other work too, the thread’s agent gets your request.

Codex Live also has these settings:

- **Account**: **Automatic** prefers a Codex Auto pool and uses the account with the most room left. To see which account it picked, point at the call's status above the composer, or on Android look at the bar at the top.
- **Account voice**: Shows the voice you hear. Codex takes it from the ChatGPT account the call runs on, so change it in ChatGPT, then start a new call. If the accounts a call can use have different voices, the settings list each one so you can align them. A green dot marks the seat in use.
- **Requested model**: Leave it on **Codex default** unless you want to try another one. Codex does not say which model it ends up using.
