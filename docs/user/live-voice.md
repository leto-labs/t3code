# Live voice

Talk with Codex about a thread while its agent works. The call knows the thread's recent conversation, answers aloud, and hands real work to the thread's agent. It is on web, desktop and Android.

## Start a call

Press the phone button beside the microphone in the composer. It works on any thread, whatever provider the thread uses, as long as the environment has a Codex account signed in with ChatGPT. On a new thread, the call sets up the workspace first.

What you both say is saved in the thread once. When you ask for work, your words become the message the agent answers, with the model and permissions the composer shows. The call tells you the result, even while your phone is locked. In a phone's browser that works as long as the phone keeps the call itself alive. The Android app keeps it going, see [On Android](#on-android).

**Hold** mutes your microphone and the speaker. **Resume** turns both back on right away. If the call said something meanwhile, **Play missed audio** plays it when you want, and you can keep talking. Starting a second call holds the first one.

If a call drops, for example because the phone locked, press **Rejoin** to go on where you left off.

## On Android

A call goes on when you lock the phone or switch to another app. Its notification has **Hold**, **Resume** and **End call**, also on the lock screen, and a bar at the top of T3 Code shows the call from every screen. Swiping T3 Code away from your recent apps ends the call.

When a phone call or another app takes the audio, the call goes on hold until you press **Resume**. If a call drops, the bar offers **Rejoin**. The call then repeats a result it told you right before the drop.

A few things differ from web and desktop:

- You can be on one call at a time.
- Send a new thread's first message before you call from it.
- What is said while the call is on hold can't be played later.
- What you type goes to the thread's agent, not to the call.

## Type during a call

On web and desktop:

- **Plain text** goes to the call, which answers aloud.
- **Images, files, `@` mentions, skills and commands** go to the thread's agent, and so does text too long to say. The call goes on, and tells you briefly what the agent found in an image.

While a call is on hold, and after it ends, everything you send goes to the agent.

## Settings

Open **Settings → Voice → Live voice** to turn calls off or choose:

- **Account**: **Automatic** prefers a Codex Auto pool and uses the account with the most room left. To see which account it picked, point at the call's status above the composer, or on Android look at the bar at the top.
- **Account voice**: Shows the voice you hear. Codex takes it from the ChatGPT account the call runs on, so change it in ChatGPT, then start a new call. If the accounts a call can use have different voices, the settings list each one so you can align them.
- **Requested model**: Leave it on **Codex default** unless you want to try another one. Codex does not say which model it ends up using.
