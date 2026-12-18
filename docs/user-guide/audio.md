# Recording, dictation and Voice Mode

Open in LegalWork: [Recorder](legalwork://app/recorder), [Recorder settings](legalwork://app/settings/recorder).

Recorder captures audio and produces a transcript. Dictation inserts recognized speech at a cursor. Voice Mode is a realtime conversation with the assistant. Local transcription uses a downloaded model on this device; cloud transcription is also available subject to account access. Check the selected source before assuming audio stays on the device. Voice Mode uses a separate provider connection.

## Recorder

With an Eigenwelt account that offers cloud transcription, LegalWork selects it automatically if transcription is not already set up. Press the microphone in chat and grant microphone access when asked. For meetings, open **More apps > Recorder** and complete setup. Use **Settings > Recorder** to select a transcription source and language. For the controls, download states, dictation setup and meeting settings, read [Recorder settings](recorder-settings.md). A local model must be installed; a cloud option must be available to your account and connected.

Choose microphone, system audio or app audio from the sources available on your platform. Grant microphone permission and any audio/screen-capture permission the OS requests. App-specific capture requires a supported macOS version; on Windows, system audio is the route for call audio across applications. Missing or disabled sources cannot be fixed by changing the chat model.

Choose **Record**, speak briefly and check that the expected audio appears in the live transcript. Use the stop control to finish and wait for finalization. Playback's Pause control is separate from capture. Open the completed recording to play it or inspect the transcript.

If cloud transcription disconnects during a meeting, audio continues recording on this device while LegalWork reconnects the live transcript. A reconnecting notice disappears automatically when the connection returns. The saved transcript flags the interruption because some speech may be missing, even when audio capture continued. Network reconnection does not restart the microphone or system-audio capture. You can still press **Stop** while offline.

Use **Import file** or the supported drop area to transcribe an existing audio/video recording. Import requires a ready local transcription model; switch to local transcription if a cloud source is selected. While it runs, the import card shows how much of the file is transcribed (for example "13:06 of 1:00:29 transcribed"). There is no time limit: a long file on a slow computer can take longer than its own length, and the app waits until it is done.

Imports share the computer with the rest of LegalWork. Only one heavy background task (an import, preparing documents for search or a review) runs at a time; the card says **Waiting for "…" to finish** while another one runs. While you type, click or scroll in LegalWork, or while a chat answers, the import runs slower or pauses for a few seconds (**Paused while you work in LegalWork**) and continues on its own once LegalWork has been quiet for about two seconds; it is never held back for more than five seconds at a time. A recording or dictation is never slowed down. Select **Stop** on the card to end an import early: what is transcribed so far is kept as **Transcript incomplete** and can be finished later with **Resume transcription**.

If the transcription engine stops, or LegalWork is closed before a local transcript is finished, the recording is saved as **Transcript incomplete** with how far it reaches; it is never shown as a finished transcript. Select **Resume transcription** in the recording's row to transcribe the rest with the selected model. Resume is available for imported files and for recordings saved as one audio file; a recording with separate microphone and system-audio files keeps what was transcribed.

If the selected model needs more memory than the computer has free (for example **Maximum** on a computer with 8 GB of memory), parts of the audio cannot be transcribed. The recording is then also saved as **Transcript incomplete**, with a note that the model needs more memory. Choose a smaller model in Recorder, then select **Resume transcription**: it continues where the text stops, with the model now selected.

**Save to workspace** or the project-linking action makes the recording/transcript available in the selected project. Check the destination rather than assuming every global recording belongs to the current matter. Rename recordings to make them findable. Deleting a recording is distinct from deleting a downloaded model.

In the transcript panel, select a transcript segment to inspect it alongside playback and use **Copy transcript** when needed. Speaker detection runs automatically; speaker labels can be provisional until processing finishes. After recording, use **Speaker settings** to rename people or assign segments correctly; reassigning all of a speaker's segments affects every segment with that label. A detected speaker number is not proof of a person's identity.

For saved cloud transcripts, select **Summarize** to generate a meeting title, summary and speaker names supported by the transcript. By default, notes contain **Main takeaways**, **Action items**, then two short **Summary** paragraphs, in the transcript's language. Action owners and deadlines are included only when supported by the conversation. Custom meeting instructions can request a different format. This remains available when automatic **Meeting Summarisation** is off. Speaker processing finishes before summary generation. Review the result and correct names in **Speaker settings** when needed.

If summary generation fails, the transcript shows the error and **Retry summary** remains available. If LegalWork says it is disconnected, open **Settings** and reconnect first, then return to the recording and select **Retry summary**. A failed or interrupted recording can still be summarized from its saved transcript. Retrying the summary does not start recording or open the microphone.

## Dictate anywhere

Open **Settings > Recorder > Dictate anywhere**, select a ready transcription source, configure the shortcut and enable dictation. Put the cursor in the target application. In **Tap** mode, press once to start and again to transcribe and insert. In **Hold** mode, hold the shortcut while speaking and release to transcribe. Escape cancels. Use the shortcut shown by the app rather than assuming a universal default.

On macOS, allow Microphone and Accessibility; Hold mode also needs Input Monitoring and may require restarting the app after the permission change. On Windows, allow microphone access for desktop apps. Some laptop Fn keys are handled by firmware and cannot be used by applications, so choose another exposed key combination if needed.

Successful system dictations are ephemeral and do not become normal recording history. If insertion fails, the dictation is retained in Recorder history so the text can be recovered. Inspect the active cursor before inserting into another application.

With dictation enabled, closing the window can leave LegalWork running in the menu bar/tray. **Start at login** enables background startup; **Quit** actually exits. Sleeping finalizes a call recording and cancels an in-flight dictation to prevent unexpected insertion after waking.

## Voice Mode

Connect OpenAI with an API key in **Settings > AI Providers**, then use the available Voice Mode control. Voice Mode uses the active saved API key; signing in with ChatGPT alone is insufficient. Disconnecting the last saved key stops Voice Mode unless you have also configured `OPENAI_API_KEY` in **Settings > Secrets** or on your server. The voice integration is provider-dependent and may be hidden until its prerequisites are met. It supports realtime interaction and available app actions. Start and end the call explicitly. Its microphone/network behavior differs from local dictation and recording; installing a local transcription model does not make Voice Mode offline.

Related: [Recorder settings](recorder-settings.md), [Settings and privacy](settings-privacy.md), [Feature availability](feature-availability.md), [Troubleshooting](troubleshooting.md).
