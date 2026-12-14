import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { describe, expect } from "vite-plus/test";

import { candidateId, lookupKeychain, parseKeychainDump, type SecurityRunner } from "./keychain.ts";

// Shaped like `security dump-keychain` output; no real Keychain is read in these tests.
const item = (
  keychain: string,
  service: string,
  account: string,
  label = service,
) => `keychain: "${keychain}"
version: 512
class: "genp"
attributes:
    0x00000007 <blob>="${label}"
    0x00000008 <blob>=<NULL>
    "acct"<blob>="${account}"
    "cdat"<timedate>=0x32303236313230313130303030305A00  "20261201100000Z\\000"
    "svce"<blob>="${service}"
`;
const LOGIN = "/Users/test/Library/Keychains/login.keychain-db";
const internet = `keychain: "${LOGIN}"
version: 512
class: "inet"
attributes:
    "acct"<blob>="someone"
    "srvr"<blob>="T3 Voice"
`;

const fakeSecurity = (dump: string, secret = "sk-test-FAKE-000000000000000000") => {
  const calls: Array<ReadonlyArray<string>> = [];
  const run: SecurityRunner = (args) =>
    Effect.sync(() => {
      calls.push(args);
      return args[0] === "dump-keychain"
        ? { stdout: dump, exitCode: 0 }
        : { stdout: `${secret}\n`, exitCode: 0 };
    });
  return { run, calls };
};

describe("parseKeychainDump", () => {
  it("reads service, account and label of generic passwords only", () => {
    const items = parseKeychainDump(
      item(LOGIN, "T3 Voice", "trk-12345678") + internet + item(LOGIN, "other", "x", "Other"),
    );
    expect(items).toEqual([
      { keychain: LOGIN, service: "T3 Voice", account: "trk-12345678", label: "T3 Voice" },
      { keychain: LOGIN, service: "other", account: "x", label: "Other" },
    ]);
  });

  it("decodes a hex blob through its quoted form", () => {
    const [parsed] = parseKeychainDump(
      `keychain: "${LOGIN}"\nclass: "genp"\nattributes:\n    "svce"<blob>=0x5433  "T3 Voice"\n    "acct"<blob>="a"\n`,
    );
    expect(parsed?.service).toBe("T3 Voice");
  });
});

describe("lookupKeychain", () => {
  it.effect("reads the single matching item by service and account, without asking", () =>
    Effect.gen(function* () {
      const { run, calls } = fakeSecurity(
        item(LOGIN, "T3 Voice", "trk-12345678") + item(LOGIN, "unrelated", "x"),
      );
      const result = yield* lookupKeychain(run, undefined);
      expect(result._tag).toBe("found");
      if (result._tag === "found")
        expect(Redacted.value(result.key)).toBe("sk-test-FAKE-000000000000000000");
      expect(calls).toEqual([
        ["dump-keychain"],
        ["find-generic-password", "-s", "T3 Voice", "-a", "trk-12345678", "-w", LOGIN],
      ]);
    }),
  );

  it.effect("matches on the Keychain Access name when the service differs", () =>
    Effect.gen(function* () {
      const { run, calls } = fakeSecurity(item(LOGIN, "api.openai.com", "trk-1", "T3 Voice"));
      expect((yield* lookupKeychain(run, undefined))._tag).toBe("found");
      expect(calls[1]).toContain("api.openai.com");
    }),
  );

  it.effect("offers masked candidates when several match, and reads only the chosen one", () =>
    Effect.gen(function* () {
      const dump =
        item(LOGIN, "T3 Voice", "trk-aaaa1111") + item(LOGIN, "T3 Voice", "trk-bbbb2222");
      const first = fakeSecurity(dump);
      const ambiguous = yield* lookupKeychain(first.run, undefined);
      expect(ambiguous._tag).toBe("ambiguous");
      expect(first.calls).toEqual([["dump-keychain"]]);
      if (ambiguous._tag !== "ambiguous") return;
      expect(ambiguous.candidates.map((candidate) => candidate.hint)).toEqual([
        "T3 Voice · login · …1111",
        "T3 Voice · login · …2222",
      ]);
      expect(JSON.stringify(ambiguous)).not.toContain("trk-bbbb2222");
      const second = fakeSecurity(dump);
      const chosen = yield* lookupKeychain(second.run, ambiguous.candidates[1]!.id);
      expect(chosen._tag).toBe("found");
      expect(second.calls[1]).toContain("trk-bbbb2222");
      const stale = fakeSecurity(dump);
      expect((yield* lookupKeychain(stale.run, "000000000000"))._tag).toBe("ambiguous");
    }),
  );

  it.effect("finds nothing when no item matches or access is denied", () =>
    Effect.gen(function* () {
      expect((yield* lookupKeychain(fakeSecurity(internet).run, undefined))._tag).toBe("none");
      const denied: SecurityRunner = (args) =>
        Effect.succeed(
          args[0] === "dump-keychain"
            ? { stdout: item(LOGIN, "T3 Voice", "trk-1"), exitCode: 0 }
            : { stdout: "", exitCode: 51 },
        );
      expect((yield* lookupKeychain(denied, undefined))._tag).toBe("none");
    }),
  );

  it("gives each item a stable id that does not contain its account", () => {
    const parsed = parseKeychainDump(item(LOGIN, "T3 Voice", "trk-12345678"))[0]!;
    expect(candidateId(parsed)).toMatch(/^[0-9a-f]{12}$/);
    expect(candidateId(parsed)).toBe(candidateId({ ...parsed }));
    expect(candidateId(parsed)).not.toContain("12345678");
  });
});
