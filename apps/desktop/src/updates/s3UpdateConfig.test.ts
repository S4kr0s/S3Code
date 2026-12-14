import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";

import {
  parseGitLsRemoteTags,
  parseS3UpdateScriptLine,
  resolveMacAppBundlePath,
  selectLatestReleaseForChannel,
  versionOfReleaseTag,
} from "./s3UpdateConfig.ts";

describe("s3UpdateConfig", () => {
  it("parses nightly and stable release tags and ignores unrelated tags", () => {
    assert.equal(
      versionOfReleaseTag("v0.1.17-nightly.20261213.6158"),
      "0.1.17-nightly.20261213.6158",
    );
    assert.equal(versionOfReleaseTag("v0.1.16"), "0.1.16");
    assert.equal(versionOfReleaseTag("v0.1.17-preview.20261213.1"), null);
    assert.equal(versionOfReleaseTag("s3-v0.1.17-nightly.20261212.6120+s3.1"), null);
  });

  it("selects the newest nightly release and gathers full changelog entries newer than current", () => {
    const offer = selectLatestReleaseForChannel({
      releases: [
        {
          tag_name: "v0.1.17-nightly.20261213.6158",
          name: "T3 Code Nightly 0.1.17-nightly.20261213.6158",
          body: "- Fix mobile icons",
          draft: false,
          prerelease: true,
          published_at: "2026-12-13T11:49:28Z",
        },
        {
          tag_name: "v0.1.17-nightly.20261213.6145",
          name: "T3 Code Nightly 0.1.17-nightly.20261213.6145",
          body: "- Faster startup",
          draft: false,
          prerelease: true,
          published_at: "2026-12-13T05:25:11Z",
        },
        {
          tag_name: "v0.1.17-nightly.20261212.6120",
          name: "T3 Code Nightly 0.1.17-nightly.20261212.6120",
          body: "- Already installed",
          draft: false,
          prerelease: true,
          published_at: "2026-12-12T16:26:46Z",
        },
        {
          tag_name: "v0.1.18-nightly.20261214.9999",
          draft: true,
          prerelease: true,
        },
      ],
      channel: "nightly",
      currentVersion: "0.1.17-nightly.20261212.6120",
      allowDowngrade: false,
      fullChangelog: true,
    });

    assert.isTrue(Option.isSome(offer));
    if (Option.isSome(offer)) {
      assert.equal(offer.value.tag, "v0.1.17-nightly.20261213.6158");
      assert.equal(offer.value.version, "0.1.17-nightly.20261213.6158");
      assert.deepEqual(
        offer.value.releaseNotes.map((entry) => entry.version),
        ["0.1.17-nightly.20261213.6158", "0.1.17-nightly.20261213.6145"],
      );
    }
  });

  it("ignores prereleases on the stable channel and honors allowDowngrade for track switches", () => {
    const releases = [
      {
        tag_name: "v0.1.17-nightly.20261213.6158",
        draft: false,
        prerelease: true,
        body: "- Nightly only",
      },
      {
        tag_name: "v0.1.16",
        draft: false,
        prerelease: false,
        body: "- Stable release",
        published_at: "2026-12-12T12:02:00Z",
      },
    ] as const;

    const blocked = selectLatestReleaseForChannel({
      releases,
      channel: "latest",
      currentVersion: "0.1.17-nightly.20261212.6120",
      allowDowngrade: false,
      fullChangelog: false,
    });
    assert.isTrue(Option.isNone(blocked));

    const allowed = selectLatestReleaseForChannel({
      releases,
      channel: "latest",
      currentVersion: "0.1.17-nightly.20261212.6120",
      allowDowngrade: true,
      fullChangelog: false,
    });
    assert.isTrue(Option.isSome(allowed));
    if (Option.isSome(allowed)) {
      assert.equal(allowed.value.tag, "v0.1.16");
      assert.equal(allowed.value.version, "0.1.16");
    }
  });

  it("parses git ls-remote tags fallback output", () => {
    const parsed = parseGitLsRemoteTags(
      [
        "aaa111\trefs/tags/v0.1.16",
        "bbb222\trefs/tags/v0.1.16^{}",
        "ccc333\trefs/tags/v0.1.17-nightly.20261213.6158",
        "ddd444\trefs/tags/not-a-release",
      ].join("\n"),
    );
    assert.deepEqual(parsed, [
      { tag_name: "v0.1.16", prerelease: false },
      { tag_name: "v0.1.17-nightly.20261213.6158", prerelease: true },
    ]);
  });

  it("parses progress, staged, and error lines emitted by prepare-s3-update.ts", () => {
    assert.deepEqual(
      parseS3UpdateScriptLine("S3_UPDATE_PROGRESS 45 Installing dependencies"),
      Option.some({ _tag: "progress", percent: 45, label: "Installing dependencies" }),
    );
    assert.deepEqual(
      parseS3UpdateScriptLine("S3_UPDATE_STAGED /Users/test/.s3/updates/staged/0.1.17/S3 Code.app"),
      Option.some({
        _tag: "staged",
        appPath: "/Users/test/.s3/updates/staged/0.1.17/S3 Code.app",
      }),
    );
    assert.deepEqual(
      parseS3UpdateScriptLine("S3_UPDATE_ERROR Merge conflicts in ChatComposer.tsx"),
      Option.some({ _tag: "error", message: "Merge conflicts in ChatComposer.tsx" }),
    );
    assert.isTrue(Option.isNone(parseS3UpdateScriptLine("==> Regular log line")));
  });

  it("extracts the macOS .app bundle path from process.execPath", () => {
    assert.deepEqual(
      resolveMacAppBundlePath("/Applications/S3 Code.app/Contents/MacOS/S3 Code"),
      Option.some("/Applications/S3 Code.app"),
    );
    assert.isTrue(resolveMacAppBundlePath("/usr/local/bin/node").pipe(Option.isNone));
  });
});
