# S3 Code: updates and releases

S3 Code follows T3 Code's release tracks. Every S3 Code release is a T3 Code release tag (nightly `vX.Y.Z-nightly.YYYYMMDD.N` or stable `vX.Y.Z`) with S3 Code's commits merged on top, and it carries exactly that version.

## Two kinds of installed app

**Release builds** (downloaded from GitHub releases, published by `.github/workflows/s3-release.yml`) are signed with a Developer ID certificate and notarized. They carry an `app-update.yml` that points electron-updater at this repository's releases, `channel: nightly` for nightly versions and `latest` for stable ones. T3 Code's own updater UI (sidebar update button, Nightly/Stable track, menu bar "Check for Updates") works unchanged.

**Source builds** (installed with `s3code/scripts/install-s3-app.sh`) also carry `Contents/Resources/s3-update.json`. When it is present, `apps/desktop/src/updates/S3SourceUpdater.ts` replaces electron-updater behind the same UI:

1. It lists T3 Code's releases on the chosen track and offers the newest tag the app does not contain yet, or new commits on the local release branch.
2. `s3code/scripts/prepare-s3-update.ts` merges that tag into the release branch in an isolated worktree, runs the S3 checks and tests and `i18n:check`, builds the app and stages it.
3. With `publishRepo` and `notaryProfile` in `s3-update.json`, the build is signed and notarized instead, and `s3code/scripts/publish-s3-release.ts` pushes the merged commit to the repository's `main` and creates the GitHub release. A failed publish is logged and does not block the local update.
4. On install it backs up `~/.s3/userdata/statev2.sqlite`, swaps `/Applications/S3 Code.app` and relaunches.

`s3-update.json` holds local paths, so it is added only to the installed copy and never to a published release.

## Merging T3 Code releases

- Merge, never rebase: published history stays as it is.
- Keep S3 changes small and at the edges so merges stay easy. S3 code lives in its own files (`voiceChat/`, `groupChat/`, `s3update/`, `apps/server/src/s3/`, `packages/client-runtime/src/voice-input/voiceChat.ts`); an upstream file gets one import and one line that pulls it in (`...(yield* S3WsHandlers.make)` in `ws.ts`, `S3ServerLayers.*` in `server.ts`). S3 tests go in S3 test files, never in upstream ones.
- Put an S3 line in an upstream list (layers, toolkits, allowlists, row kinds, imports) next to entries that have not changed for weeks (`git blame`), not next to the newest ones: upstream appends there, and a line beside its addition conflicts on every merge.
- To check a restructure, replay recent upstream changes against the fork: `git merge-tree --write-tree --name-only --merge-base=<last merged tag> HEAD <older tag>` for a few older tags, and count the conflicting files.
- Translation catalogs (`apps/web/src/i18n/translations/*.json`) conflict on every merge because both sides append keys. The updater takes upstream's file and re-appends the S3 keys (`apps/server/src/s3update/nightly.ts`); `vp run i18n:check` confirms. Never run `vp run i18n:generate` for this: it rewrites unrelated upstream keys.
- `s3code/scripts/nightly-status.sh` shows, read-only, the newest nightly, its distance from `s3/main`, and a dry-run merge with conflicting files.
- S3 changes add no database migrations of their own; the numbers would collide with upstream.

## S3 app identity

Packaged builds are "S3 Code" with their own identity; dev runs (`VITE_DEV_SERVER_URL` set) keep upstream's name, `~/.t3/dev` and Electron profile.

- **Constants:** `scripts/lib/s3-brand.ts` (product name, `appId` `dev.s3code.app`, data root `~/.s3`, Electron profile, release file names, release repository, signing entitlements).
- **Name in copy:** source strings and translation catalogs stay upstream's ("T3 Code"), so their hash keys and merges are untouched. `scripts/lib/s3-brand-vite-plugin.ts` swaps "T3 Code" for "S3 Code" in production output only: web chunks and workers, `index.html` and the PWA manifest, and the desktop main and worker bundles. Messages the GT compiler hashed at build time keep their key; for messages hashed at runtime the plugin adds catalog aliases keyed by the rebranded English, so translations still apply.
- **Not renamed:** server-authored text (errors, agent instructions, MCP tool descriptions), mobile, code identifiers, package names, `T3CODE_*` env vars, `t3code` folders, the `t3` CLI name, and the `.t3` layout inside the data root. New worktree branches use the `s3/` prefix; `t3/` branches are still recognized.
- **Signing:** S3 Code has no passkey domain, so signed builds skip T3 Code's passkey provisioning and use plain entitlements (`renderS3MacEntitlements`). Notarization runs when `APPLE_KEYCHAIN_PROFILE` names a notarytool keychain profile.
- **Upstream touch points** (re-check on merges): `scripts/build-desktop-artifact.ts` (app id, product name, Info.plist usage strings, no `t3code://` schemes, artifact names, mac signing), `scripts/lib/brand-assets.ts` (icons from `s3code/assets/`), `apps/web/vite.config.ts` and `apps/desktop/vite.config.ts` (plugin), `apps/desktop/src/app/DesktopStatePaths.ts` (`~/.s3`), `DesktopEarlyElectronStartup.ts`, `DesktopEnvironment.ts`, `DesktopUserData.ts`, `DesktopStartupRecovery.ts` (releases link), `apps/web/src/components/T3Wordmark.tsx` (draws "S3"), `packages/shared/src/git.ts` and `paletteSearch.ts` (branch prefix, T3 prefixes still match), plus their tests.
- **Icons:** `s3code/assets/`. `scripts/export-brand-icons.ts` would overwrite the production entries; do not run it for S3.
- **Coexistence with T3 Code:** own bundle id and name, own Electron profile (own single-instance lock and Keychain "Safe Storage" item), own data root, no `t3code://` URL schemes, its own update feed, and the backend port is scanned from 3773 upward. The `t3` command S3 writes lives in `~/.s3/bin` and is only put on PATH from Settings.
- **Seeded data** (install script only): settings, keybindings, model manifest, themes, attachments, speech models, providers (without caches, logs, daemons) and `statev2.sqlite` (SQLite `.backup`, read-only source). From `secrets/` only `secret-request-salt.bin` and `files/`, which existing threads reference. Identity files, keys, logs and runtime files are not copied, so S3 Code is its own environment. The seed turns off `continueThreadsAfterServerUpdate` and `autoResumeLimitedThreads`, so turns running in T3 Code at copy time are not continued a second time.
