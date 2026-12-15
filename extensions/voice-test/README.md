# ACB browser voice test

`/voicetest` opens a **tool-free** conversation in a fresh Pi session. It doesn't change the current chat's model or tools. It can't make phone calls, book or pay for anything. For a resumable chat with owner-level tools, use [Relay](RELAY.md).

## Use

Reload ACB after installation and enter `/voicetest`. The browser checks that the extension is present before submitting commands. Use headphones to avoid speaker feedback.

- **Start microphone** requests access and loads local Silero voice detection. After about 1.4 seconds of quiet, transcription starts. If you resume speaking before it finishes, the next segment includes the unsent audio. Only the accepted transcript is submitted. The 30-second unsent audio limit stops partial requests.
- Speak over a reply or press **Interrupt** to cancel generation, synthesis and playback without discarding pending microphone input. **Stop microphone** releases capture and cancels the turn.
- **Send text** tests replies and speech without opening a microphone.
- **End test & summarise** stops capture and playback and requests a short summary. After a real utterance, use **Open saved transcript**. An unused test leaves no saved chat. Reopening starts a new test.

Hiding the tab pauses capture; restart it manually. Disconnecting, navigating away or dismissing the test releases the mic. Voice turns aren't automatically replayed. The transcript may include unplayed words. Timing metrics measure scheduling, not what anyone heard.

## Data and deployment

The [browser](../../src/client/voice-test.ts) uses local transcription and ZONOS3-Mini speech. Only text and conversation history go to Venice `deepseek-v4-1-flash-1214`. The [Pi extension](index.ts) handles credentials and requests responses without coding-chat context or action tools. Errors don't switch providers.

Audio stays in local services and tab memory, not uploads. Text, summaries and timings persist in private Pi sessions until deleted; backups may retain them. Pi doesn't flush custom-only sessions, so the extension saves actual utterances through the session manager before generation and fails closed if that capability is absent.

`deploy-agentchatbox` installs the package and bundles local Silero assets. See [dependencies](../../package.json), [licences](../../assets/voice-vad-LICENSES.txt) and `infra/docs/acb-voice-calling.md` for operations and recovery. `tests/voice-test.test.ts` checks real-file persistence and replay; `tests/ui-smoke.test.ts` uses synthetic audio, not the machine's microphone.
