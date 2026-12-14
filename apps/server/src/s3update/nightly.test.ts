import { describe, expect, it } from "vite-plus/test";

import { appendS3CatalogKeys, mergeAgentContextBudget, newestNightlyTag } from "./nightly.ts";

describe("newestNightlyTag", () => {
  it("compares tag parts as numbers and ignores other tags", () => {
    expect(
      newestNightlyTag([
        "v0.1.17-nightly.20261212.5",
        "v0.1.17-nightly.20261212.10",
        "v0.1.16-nightly.20261213.99",
        "v0.1.18",
        "v0.1.18-nightly.20261212",
        "s3-v0.1.17-nightly.20261212.6120+s3.1",
      ]),
    ).toBe("v0.1.17-nightly.20261212.10");
    expect(newestNightlyTag(["v0.1.18"])).toBeNull();
  });
});

describe("appendS3CatalogKeys", () => {
  const base = `{\n  "a": "A",\n  "gone": "G"\n}\n`;
  const theirs = `{\n  "a": "A2",\n  "u": ["up ", ["n"]]\n}\n`;
  const ours = `{\n  "a": "A",\n  "gone": "G",\n  "u": "ours",\n  "s1": "S, \\"one\\"}",\n  "s2": [\n    "x ",\n    ["y"]\n  ]\n}\n`;

  it("keeps upstream's catalog and re-appends only S3's keys in their own formatting", () => {
    const { text, added } = appendS3CatalogKeys({ base, ours, theirs });
    expect(added).toEqual(["s1", "s2"]);
    expect(text).toBe(
      `{\n  "a": "A2",\n  "u": ["up ", ["n"]],\n  "s1": "S, \\"one\\"}",\n  "s2": [\n    "x ",\n    ["y"]\n  ]\n}\n`,
    );
    expect(JSON.parse(text)).toMatchObject({ a: "A2", u: ["up ", ["n"]], s1: 'S, "one"}' });
  });

  it("treats every key as S3's when the catalog is new on both sides", () => {
    const { text } = appendS3CatalogKeys({ base: null, ours: `{ "s": 1 }`, theirs: `{}\n` });
    expect(JSON.parse(text)).toEqual({ s: 1 });
  });
});

describe("mergeAgentContextBudget", () => {
  it("keeps upstream's values plus S3's own growth", () => {
    const merged = mergeAgentContextBudget({
      base: `{ "a": 10, "b": 5 }`,
      ours: `{ "a": 13, "b": 5 }`,
      theirs: `{ "a": 20, "b": 4 }`,
    });
    expect(JSON.parse(merged)).toEqual({ a: 23, b: 4 });
  });
});
