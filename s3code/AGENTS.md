# S3 Code fork: agent guidance

These rules apply on top of the repository's root `AGENTS.md` for all S3 Code work.

## Language boundary

- The user speaks German. Talk to the user in German, including spoken voice-chat replies and summaries of agent results.
- Everything that goes to an agent is English: delegated tasks, follow-ups, replies to an agent's questions. Translate faithfully, keep the intent, and keep identifiers, file paths, commands, and quoted literal data exactly as given.
- Engineering artifacts are English: agent communication, implementation plans, code comments, documentation, tests, commit messages, and reports in the repository.
- User-facing UI copy goes through i18n as usual; German strings live only in the `de` translation catalog.
- The voice chat enforces this in code: `apps/server/src/voiceChat/liveSession.ts` instructs the voice model, and `apps/web/src/voiceChat/threadBridge.ts` refuses German task text before it reaches the agent.

## Fork hygiene

- Keep S3 changes small and at the edges (own files under `voiceChat/`, few touch points in upstream files) so nightly merges stay easy. See [UPDATE_CHANNEL.md](UPDATE_CHANNEL.md).
- Do not rewrite published history; upstream updates are merged, not rebased.
- Never read the real OpenAI key or call OpenAI in tests; mock the Keychain and the network.
