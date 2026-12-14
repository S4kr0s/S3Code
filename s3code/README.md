# S3 Code fork notes

S3 Code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with T3 Tools, Inc. The project README is [.github/README.md](../.github/README.md).

- Remote `upstream` = `pingdotgg/t3code` (fetch only, for new versions).
- Branch `main` (`s3/main` locally) = the newest merged T3 Code release plus S3 Code's changes.
- Agent guidance for this fork: [AGENTS.md](AGENTS.md). How updates and releases work: [UPDATE_CHANNEL.md](UPDATE_CHANNEL.md).
- Check for a new T3 Code nightly (read-only): `s3code/scripts/nightly-status.sh`.

## Voice chat: storing the key

The voice chat uses your own OpenAI API key. Never paste it into a chat, an issue, or a file in the repo.

**Recommended: the macOS Keychain.**

1. Open Keychain Access and choose "New Password Item".
2. Name: `T3 Voice`; Account: any label you like; Password: the OpenAI API key.
3. On the first call macOS asks whether `security` may read the item. Choose "Allow", or "Always Allow" for lasting access.

If several items are named `T3 Voice`, S3 Code shows a picker. It lists the name, the keychain, and the last four characters of the account, never the key. The choice is remembered.

**Fallback:** enter the key in the app under _Settings → Voice_. It is used only when no Keychain item is found.

## Using the voice chat

1. Open a thread. The voice chat button (wave icon) sits next to the dictation microphone.
2. Click it and allow microphone access. Then speak German; talking over the answer interrupts it.
3. Asking it to tell the agent to do something sends a task to the thread on screen. The voice translates the task into English for the agent and summarizes the agent's English results, approvals, and questions in German.
4. It manages all of S3 Code, not just this thread: list projects and threads, check progress and blockers of any thread, start a new thread in a project, send follow-ups, stop a run, and switch the window to a thread. Name threads by their title. Before it acts on another thread or starts a new one, it says what it will do and waits for your yes.
5. It can answer an agent's approval or question only after it read the request out and you confirmed your answer aloud. It never deletes or archives anything.
6. The bar above the composer has mute and hang up. The call stays up while you switch threads; it ends when you leave the chat (for example to Settings).

## Running from source

```sh
corepack pnpm install          # once, and after updates
corepack pnpm exec vp run dev:desktop
```

The dev build uses its own data directory (`~/.t3/dev`). An installed S3 Code or T3 Code app and its data stay untouched.

## Installing from a checkout

`s3code/scripts/install-s3-app.sh` builds the macOS arm64 app from the checkout, installs `/Applications/S3 Code.app`, and on its first run copies settings and threads from an existing T3 Code install (`~/.t3/userdata`, read only) to `~/.s3/userdata`. An app installed this way updates from source: its update button merges the newest T3 Code release into the checkout, runs the S3 checks and tests, rebuilds and swaps the app. Quit S3 Code before reinstalling.

Flags: `--skip-build`, `--no-install`, `--seed-only`, `--checkout-dir <dir>`, and the publishing pair below.

## Publishing releases

`.github/workflows/s3-release.yml` runs every hour. For each new T3 Code release (the newest nightly, and the newest stable when it is not older than that nightly) without an S3 Code release, it merges the tag into `main` on a macOS runner, runs the S3 checks and tests, builds, signs and notarizes the app, pushes the merge to `main` and creates the GitHub release `v<T3 Code version>` with the dmg, zip and update manifest (nightlies as pre-releases). A merge conflict or failed build opens an issue instead; resolve it on `main` and the next run retries. It also keeps every workflow inherited from T3 Code disabled.

Because the workflow pushes merges, pull `main` before committing fork changes. Fork changes reach users with the next T3 Code release.

Repository secrets it needs:

- `RELEASE_TOKEN`: fine-grained token for this repository with Contents and Workflows read/write (pushing a merge that changes `.github/workflows` needs the Workflows permission).
- `MAC_CERTIFICATE_P12` (base64) and `MAC_CERTIFICATE_PASSWORD`: the Developer ID Application certificate and its key.
- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`: for notarization.

To publish by hand (a fallback when the workflow is down), pull `main` first, since the workflow may already have merged the same tag. You need the certificate in the login keychain, a notarytool keychain profile (`xcrun notarytool store-credentials <profile> --apple-id <id> --team-id <team>`), and the GitHub CLI signed in with push access:

```sh
s3code/scripts/install-s3-app.sh --publish-repo <owner>/S3Code --notary-profile <profile>
```

This builds HEAD signed and notarized, pushes it to `main` (fast-forward only), creates the release, and installs the app. A release that already exists is left alone. An app installed this way keeps updating from source and publishing; install a release build afterwards so it does not race the workflow.
