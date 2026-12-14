// No imports: `s3code/scripts/update-to-nightly.ts` runs this file with plain Node type stripping.

export const UPDATE_SCRIPT_PATH = "s3code/scripts/update-to-nightly.ts";
/** Kept in the git common dir so they never dirty the checkout. */
export const UPDATE_LOCK_FILE = "s3-update.lock";
export const UPDATE_LOG_FILE = "s3-update.log";
export const RESULT_PREFIX = "RESULT: ";

export type UpdateRunResult = "updated" | "up-to-date" | "failed";

const NIGHTLY_TAG = /^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d+)\.(\d+)$/;

/** Picks the newest `vX.Y.Z-nightly.<date>.<run>` tag by numeric parts, ignoring other tags. */
export function newestNightlyTag(tags: Iterable<string>): string | null {
  let best: { tag: string; parts: number[] } | null = null;
  for (const raw of tags) {
    const tag = raw.trim();
    const match = NIGHTLY_TAG.exec(tag);
    if (!match) continue;
    const parts = match.slice(1).map(Number);
    if (best === null || compareParts(parts, best.parts) > 0) best = { tag, parts };
  }
  return best?.tag ?? null;
}

function compareParts(a: number[], b: number[]): number {
  for (let index = 0; index < a.length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export const isTranslationCatalog = (path: string) =>
  /^apps\/(web|mobile)\/src\/i18n\/translations\/[^/]+\.json$/.test(path);

export const isGeneratedFile = (path: string) => /\.generated\.[cm]?[jt]sx?$/.test(path);

interface CatalogEntry {
  readonly key: string;
  /** The value's source text, so re-appended entries keep the catalog's own formatting. */
  readonly raw: string;
}

/** Lists a JSON object's top-level entries in file order. Throws on anything but an object. */
function catalogEntries(text: string): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  let index = skipSpace(text, 0);
  if (text[index] !== "{") throw new Error("Catalog is not a JSON object.");
  index = skipSpace(text, index + 1);
  if (text[index] === "}") return entries;
  while (index < text.length) {
    const keyStart = index;
    index = skipString(text, index);
    const key = JSON.parse(text.slice(keyStart, index)) as string;
    index = skipSpace(text, index);
    if (text[index] !== ":") throw new Error(`Expected ":" after ${key}.`);
    index = skipSpace(text, index + 1);
    const valueStart = index;
    index = skipValue(text, index);
    entries.push({ key, raw: text.slice(valueStart, index) });
    index = skipSpace(text, index);
    if (text[index] === ",") {
      index = skipSpace(text, index + 1);
      continue;
    }
    if (text[index] === "}") return entries;
    throw new Error(`Unexpected character after ${key}.`);
  }
  throw new Error("Catalog ends before its closing brace.");
}

function skipSpace(text: string, index: number): number {
  while (index < text.length && /\s/.test(text[index]!)) index += 1;
  return index;
}

function skipString(text: string, index: number): number {
  if (text[index] !== '"') throw new Error("Expected a string.");
  index += 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") index += 2;
    else if (char === '"') return index + 1;
    else index += 1;
  }
  throw new Error("Unterminated string.");
}

function skipValue(text: string, index: number): number {
  const first = text[index];
  if (first === '"') return skipString(text, index);
  if (first === "{" || first === "[") {
    let depth = 0;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        index = skipString(text, index);
        continue;
      }
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) return index + 1;
      }
      index += 1;
    }
    throw new Error("Unterminated value.");
  }
  while (index < text.length && !/[\s,}\]]/.test(text[index]!)) index += 1;
  return index;
}

/**
 * Upstream's catalog plus S3's own keys: those on our side that the merge base did not have.
 * Keys upstream already carries keep upstream's value.
 */
export function appendS3CatalogKeys(input: {
  readonly base: string | null;
  readonly ours: string;
  readonly theirs: string;
}): { readonly text: string; readonly added: ReadonlyArray<string> } {
  const known = new Set([
    ...(input.base === null ? [] : catalogEntries(input.base).map(({ key }) => key)),
    ...catalogEntries(input.theirs).map(({ key }) => key),
  ]);
  const added = catalogEntries(input.ours).filter(({ key }) => !known.has(key));
  if (added.length === 0) return { text: input.theirs, added: [] };
  const close = input.theirs.lastIndexOf("}");
  const head = input.theirs.slice(0, close).trimEnd();
  const body = added.map(({ key, raw }) => `  ${JSON.stringify(key)}: ${raw}`).join(",\n");
  const text = `${head}${head.endsWith("{") ? "" : ","}\n${body}\n}${input.theirs.slice(close + 1)}`;
  JSON.parse(text);
  return { text, added: added.map(({ key }) => key) };
}

/** The outcome a finished run logged last, or null while it runs or if it never finished. */
export const AGENT_CONTEXT_BUDGET_FILE = "apps/server/src/provider/agentContextBudget.json";

/** Takes upstream's measured budget and re-adds what S3's own tools and text add to it. */
export function mergeAgentContextBudget(input: {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}): string {
  const base = JSON.parse(input.base) as Record<string, number>;
  const ours = JSON.parse(input.ours) as Record<string, number>;
  const theirs = JSON.parse(input.theirs) as Record<string, number>;
  const merged = Object.fromEntries(
    Object.entries(theirs).map(([key, value]) => [
      key,
      value + (ours[key] ?? 0) - (base[key] ?? 0),
    ]),
  );
  return `${JSON.stringify(merged, null, 2)}\n`;
}

export function runResultOf(lines: ReadonlyArray<string>): UpdateRunResult | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.startsWith(RESULT_PREFIX)) continue;
    const value = line.slice(RESULT_PREFIX.length).trim();
    return value === "updated" || value === "up-to-date" || value === "failed" ? value : null;
  }
  return null;
}
