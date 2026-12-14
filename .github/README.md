<h1 align="center">S3 Code</h1>

<p align="center">An unofficial fork of T3 Code with voice chat and multi-agent group chats.</p>

<p align="center">
  <a href="https://github.com/S4kr0s/S3Code/releases"><strong>Download</strong></a> ·
  <a href="../s3code/README.md">Fork notes</a> ·
  <a href="../docs/README.md">T3 Code docs</a>
</p>

> [!IMPORTANT]
> S3 Code is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. Please report problems with S3 Code here, not to the T3 Code project.

S3 Code is everything T3 Code is (one fast interface for the coding agents on your machine: Claude Code, Codex, OpenCode, Antigravity and more) plus a few features of its own. It installs as its own app with its own data folder (`~/.s3`), so it runs side by side with T3 Code.

## What S3 Code adds

### Voice chat

Talk to your agents. The wave button next to the composer starts a live voice call (OpenAI GPT-Live) that can drive all of S3 Code, not just the thread on screen:

- give the agent of the current thread a task, or send follow-ups to any thread;
- ask what any thread is doing, whether it is blocked, and what it found;
- start new threads in a project and switch the window to a thread;
- answer an agent's approval or question, after reading it out and hearing your confirmation.

It never deletes or archives anything. Before it acts on another thread it says what it will do and waits for your yes. Choose the voice and push to talk in Settings → Voice. In the desktop app a small overlay shows the call while S3 Code is in the background. The voice currently speaks German with you and talks to the agents in English.

You need your own OpenAI API key: see [storing the key](../s3code/README.md#voice-chat-storing-the-key).

### Group chats

Put several agents in one room and let them brainstorm, review each other or split a problem. Start one with **New group chat** in the sidebar and pick the participants: any mix of providers and models, each with its own effort setting.

- Agents answer in parallel or one after another, see each other's messages, and can pass when they have nothing to add.
- Mention one with `@handle` to address it directly.
- Attach images and files, as in a normal thread. Unsent drafts are kept per room.
- **Supervised** rooms ask you before an agent edits files or runs commands.
- Each participant runs in a normal thread, so inline visuals, tool calls and diffs look the same as everywhere else. Copy a room's ID from the sidebar to let an agent look up what the room discussed.

### One-click updates that follow T3 Code

S3 Code follows T3 Code. Within about an hour of each T3 Code release, an automated build merges S3 Code's changes on top, signs, notarizes and publishes it here with the same version. For now, use the nightly track: stable builds appear only once T3 Code ships its next stable release. When an update is ready, click the update button at the bottom left of the sidebar. That's all.

## Install

[Download the latest release](https://github.com/S4kr0s/S3Code/releases) for macOS on Apple silicon, open the `.dmg` and drag **S3 Code** into Applications. Updates then arrive through the app.

Nightly builds are marked as pre-releases. Other platforms are not built yet; the source still builds for them as T3 Code does.

## Build from source

S3 Code builds exactly like T3 Code. See [the development guide](../docs/operations/00_development.md), then:

```sh
corepack pnpm install
corepack pnpm exec vp run dev:desktop
```

Fork specifics (branches, merging new T3 Code releases, publishing a release) are in [s3code/README.md](../s3code/README.md).

## License

The source code is MIT licensed, like T3 Code's. The MIT license covers the code only: T3 Code's name, logos and branding belong to T3 Tools, Inc. (see [TRADEMARK.md](../TRADEMARK.md)). S3 Code uses its own name and icons.
