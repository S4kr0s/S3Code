// oxlint-disable effecttsgo/node-builtin-import -- A synchronous Vite build plugin.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { brandText } from "./s3-brand.ts";

type HashSource = (input: { readonly source: unknown; readonly dataFormat: string }) => string;

const CATALOG = /[\\/]i18n[\\/]translations[\\/]([^\\/]+)\.json$/;

const loadHashSource = (appDir: string, gtPackage: string): HashSource => {
  const fromApp = NodeModule.createRequire(NodePath.join(appDir, "package.json"));
  const fromGt = NodeModule.createRequire(fromApp.resolve(gtPackage));
  return (fromGt("generaltranslation/id") as { hashSource: HashSource }).hashSource;
};

const brandTree = (value: unknown): unknown => JSON.parse(brandText(JSON.stringify(value)));

/**
 * Adds a key for each rebranded message that the runtime hashes from its (now rebranded) text.
 * Messages the GT compiler hashed at build time keep their upstream key. A key whose English
 * does not hash back to it (context, JSX) is never runtime-hashed and needs no alias.
 */
const brandCatalog = (
  catalog: Record<string, unknown>,
  english: Record<string, unknown>,
  hashSource: HashSource,
) => {
  const aliases: Record<string, unknown> = {};
  for (const [key, source] of Object.entries(english)) {
    const translated = catalog[key];
    if (translated === undefined || !JSON.stringify(source).includes("T3 Code")) continue;
    if (hashSource({ source, dataFormat: "MESSAGE_TREE" }) !== key) continue;
    const alias = hashSource({ source: brandTree(source), dataFormat: "MESSAGE_TREE" });
    aliases[alias] = translated;
  }
  return { ...catalog, ...aliases };
};

/**
 * S3 Code: production builds show "S3 Code" wherever upstream copy says "T3 Code", without
 * touching source strings or catalog keys. Output text is swapped after the GT compiler hashed
 * it; catalogs get aliases for the few messages hashed at runtime. Dev builds stay unbranded.
 */
export function s3BrandPlugin(input: { readonly appDir: string; readonly gtPackage: string }) {
  let hashSource: HashSource | undefined;
  let outDir: string | undefined;
  return {
    name: "s3code:brand",
    enforce: "post" as const,
    load(id: string) {
      const match = CATALOG.exec(id);
      if (!match || match[1] === "en") return null;
      hashSource ??= loadHashSource(input.appDir, input.gtPackage);
      const read = (file: string) =>
        JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>;
      const english = read(NodePath.join(NodePath.dirname(id), "en.json"));
      return JSON.stringify(brandCatalog(read(id), english, hashSource));
    },
    // renderChunk misses some split chunks, so rewrite the final bundle; same length keeps maps valid.
    generateBundle(_options: unknown, bundle: Record<string, { type: string; code?: string }>) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === "chunk" && chunk.code !== undefined) chunk.code = brandText(chunk.code);
      }
    },
    transformIndexHtml(html: string) {
      return brandText(html);
    },
    configResolved(config: { readonly root: string; readonly build: { readonly outDir: string } }) {
      outDir = NodePath.resolve(config.root, config.build.outDir);
    },
    // Public files skip the bundle; the PWA manifest names the app.
    closeBundle() {
      if (outDir === undefined) return;
      const manifest = NodePath.join(outDir, "manifest.webmanifest");
      if (!NodeFS.existsSync(manifest)) return;
      NodeFS.writeFileSync(manifest, brandText(NodeFS.readFileSync(manifest, "utf8")));
    },
  };
}
