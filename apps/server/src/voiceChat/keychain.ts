// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest for a stable candidate id.
import * as NodeCrypto from "node:crypto";

import type { VoiceChatKeychainCandidate } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

/** Keychain items the voice chat accepts, matched on service or label (Keychain Access "Name"). */
const VOICE_CHAT_KEYCHAIN_NAMES = ["T3 Voice", "t3code-voice-chat-openai"] as const;

export interface KeychainItem {
  readonly keychain: string;
  readonly service: string;
  readonly account: string;
  readonly label: string;
}

export type KeychainLookup =
  | { readonly _tag: "none" }
  | { readonly _tag: "found"; readonly key: Redacted.Redacted<string> }
  | { readonly _tag: "ambiguous"; readonly candidates: ReadonlyArray<VoiceChatKeychainCandidate> };

/** Runs `/usr/bin/security` with these arguments. Failures resolve to a non-zero exit code. */
export type SecurityRunner = (
  args: ReadonlyArray<string>,
) => Effect.Effect<{ readonly stdout: string; readonly exitCode: number }>;

const ATTRIBUTE = /^\s*(0x00000007|"acct"|"svce")\s*<blob>=(?:0x[0-9A-Fa-f]+\s+)?"(.*)"\s*$/;

/** Reads item metadata from `security dump-keychain` output (run without `-d`, so it holds no secrets). */
export function parseKeychainDump(dump: string): ReadonlyArray<KeychainItem> {
  const items: KeychainItem[] = [];
  let keychain = "";
  let current: { service: string; account: string; label: string } | null = null;
  const flush = () => {
    if (current) items.push({ keychain, ...current });
    current = null;
  };
  for (const line of dump.split(/\r?\n/)) {
    const header = /^keychain:\s*"(.*)"\s*$/.exec(line);
    if (header) {
      flush();
      keychain = header[1] ?? "";
      continue;
    }
    if (/^class:/.test(line)) {
      flush();
      if (/^class:\s*"genp"/.test(line)) current = { service: "", account: "", label: "" };
      continue;
    }
    if (!current) continue;
    const attribute = ATTRIBUTE.exec(line);
    if (!attribute) continue;
    const value = attribute[2] ?? "";
    if (attribute[1] === '"acct"') current.account = value;
    else if (attribute[1] === '"svce"') current.service = value;
    else current.label = value;
  }
  flush();
  return items;
}

function matchingItems(items: ReadonlyArray<KeychainItem>) {
  const names = new Set<string>(VOICE_CHAT_KEYCHAIN_NAMES);
  return items.filter((item) => names.has(item.service) || names.has(item.label));
}

/** A stable choice id that names an item without revealing its account. */
export const candidateId = (item: KeychainItem) =>
  NodeCrypto.createHash("sha256")
    .update(`${item.keychain}\u0000${item.service}\u0000${item.account}`)
    .digest("hex")
    .slice(0, 12);

const maskAccount = (account: string) => (account.length <= 4 ? "…" : `…${account.slice(-4)}`);

const keychainName = (path: string) =>
  (path.split("/").pop() ?? path).replace(/\.keychain(-db)?$/, "");

const describeCandidate = (item: KeychainItem): VoiceChatKeychainCandidate => ({
  id: candidateId(item),
  hint: `${item.label || item.service} · ${keychainName(item.keychain)} · ${maskAccount(item.account)}`,
});

export const lookupKeychain = Effect.fn("Keychain.lookupKeychain")(function* (
  run: SecurityRunner,
  choice: string | undefined,
) {
  const dump = yield* run(["dump-keychain"]);
  if (dump.exitCode !== 0) return { _tag: "none" } as KeychainLookup;
  const matches = matchingItems(parseKeychainDump(dump.stdout));
  if (matches.length === 0) return { _tag: "none" } as KeychainLookup;
  const chosen =
    matches.length === 1 ? matches[0] : matches.find((item) => candidateId(item) === choice);
  if (!chosen)
    return { _tag: "ambiguous", candidates: matches.map(describeCandidate) } as KeychainLookup;
  const args = ["find-generic-password", "-s", chosen.service, "-a", chosen.account, "-w"];
  const read = yield* run(chosen.keychain ? [...args, chosen.keychain] : args);
  const value = read.stdout.trim();
  // A denied access prompt reads as "no key here"; the settings key may still apply.
  if (read.exitCode !== 0 || value === "") return { _tag: "none" } as KeychainLookup;
  return { _tag: "found", key: Redacted.make(value) } as KeychainLookup;
});
