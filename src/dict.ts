// Turns extracted entities into kindlegen dictionary source (OPF + XHTML) and builds the .mobi.
import type { Entity } from "./ai";

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// Honorifics and articles that would make useless one-word headwords.
const SKIP = new Set([
  "mr",
  "mrs",
  "ms",
  "miss",
  "dr",
  "sir",
  "lady",
  "lord",
  "king",
  "queen",
  "prince",
  "princess",
  "captain",
  "saint",
  "st",
  "the",
  "aunt",
  "uncle",
  "father",
  "mother",
  "master",
  "madam",
  "professor",
]);

// Every string a reader might highlight: full names, aliases and their capitalised parts.
export function lookupForms(e: Entity): string[] {
  const forms = new Set<string>();
  for (const n of [e.name, ...e.aliases]) {
    const full = n.trim();
    if (!full) continue;
    forms.add(full);
    for (const part of full.split(/[\s‐-―-]+/)) {
      const w = part.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      // Skips lowercase particles ("of", "de", "von"); uppercase and caseless scripts pass.
      if (
        w.length >= 2 &&
        !SKIP.has(w.toLowerCase()) &&
        w[0] === w[0].toUpperCase()
      )
        forms.add(w);
    }
  }
  return [...forms];
}

function possessives(f: string): string[] {
  return /s$/i.test(f)
    ? [`${f}'`, `${f}’`, `${f}'s`, `${f}’s`]
    : [`${f}'s`, `${f}’s`];
}

function entityHtml(e: Entity): string {
  const parts = [
    `<b>${esc(e.name)}</b> <i>(${e.kind === "character" ? "character" : "location"})</i>`,
  ];
  if (e.description) parts.push(`<p>${esc(e.description)}</p>`);
  if (e.traits.length) parts.push(`<p>${e.traits.map(esc).join(" · ")}</p>`);
  if (e.aliases.length)
    parts.push(`<p><i>Also called: ${e.aliases.map(esc).join(", ")}</i></p>`);
  return parts.join("");
}

export function buildSource(
  entities: Entity[],
  title: string,
  language: string,
) {
  // Forms shared by several entities (e.g. a family surname) open one entry listing all of them.
  const byForm = new Map<string, { form: string; ids: Set<number> }>();
  entities.forEach((e, i) => {
    for (const f of lookupForms(e)) {
      const key = f.toLowerCase();
      if (!byForm.has(key)) byForm.set(key, { form: f, ids: new Set() });
      byForm.get(key)!.ids.add(i);
    }
  });
  const groups = new Map<string, { forms: string[]; ids: number[] }>();
  for (const { form, ids } of byForm.values()) {
    const sig = [...ids].sort((a, b) => a - b).join(",");
    if (!groups.has(sig))
      groups.set(sig, { forms: [], ids: [...ids].sort((a, b) => a - b) });
    groups.get(sig)!.forms.push(form);
  }
  const entries = [...groups.values()].map(({ forms, ids }) => {
    const orths = forms
      .map(
        (f) =>
          `<idx:orth value="${esc(f)}"><idx:infl>${possessives(f)
            .map((p) => `<idx:iform value="${esc(p)}"/>`)
            .join("")}</idx:infl></idx:orth>`,
      )
      .join("");
    const body = ids.map((i) => entityHtml(entities[i])).join("<hr/>");
    return `<idx:entry name="default" scriptable="yes" spell="yes">${orths}${body}</idx:entry>`;
  });
  // kindlegen only knows some region tags (lt-lt maps to 0, so the Kindle never offers the dictionary); the primary subtag always works.
  const lang = esc((language || "en").toLowerCase().split(/[-_]/)[0]);
  const html = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns:idx="https://kindlegen.s3.amazonaws.com/AmazonKindlePublishingGuidelines.pdf" xmlns:mbp="https://kindlegen.s3.amazonaws.com/AmazonKindlePublishingGuidelines.pdf">
<head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"/></head>
<body><mbp:frameset>
${entries.join("\n<hr/>\n")}
</mbp:frameset></body></html>`;
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package unique-identifier="uid" version="2.0" xmlns="http://www.idpf.org/2007/opf">
<metadata><dc-metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:Identifier id="uid">characters-${Date.now()}</dc:Identifier>
<dc:Title>${esc(title)} — Characters &amp; Places</dc:Title>
<dc:Language>${lang}</dc:Language>
<dc:Creator>Who's Who</dc:Creator>
</dc-metadata><x-metadata>
<DictionaryInLanguage>${lang}</DictionaryInLanguage>
<DictionaryOutLanguage>${lang}</DictionaryOutLanguage>
<DefaultLookupIndex>default</DefaultLookupIndex>
</x-metadata></metadata>
<manifest><item id="content" href="content.html" media-type="application/xhtml+xml"/></manifest>
<spine><itemref idref="content"/></spine>
</package>`;
  return { opf, html, entryCount: entries.length };
}

declare global {
  // Provided by public/wasm_exec.js (Go's WebAssembly loader).
  var Go: new () => {
    importObject: WebAssembly.Imports;
    run(i: WebAssembly.Instance): Promise<void>;
  };
  var kindlegenBuild:
    | ((
        files: Record<string, Uint8Array>,
        opf: string,
        opt?: object,
      ) => { mobi?: Uint8Array; warnings: string[]; error?: string })
    | undefined;
}

let ready: Promise<void> | undefined;
function loadKindlegen(): Promise<void> {
  ready ??= (async () => {
    const go = new Go();
    const { instance } = await WebAssembly.instantiateStreaming(
      fetch(import.meta.env.BASE_URL + "kindlegen.wasm"),
      go.importObject,
    );
    void go.run(instance);
    while (!globalThis.kindlegenBuild)
      await new Promise((r) => setTimeout(r, 10));
  })();
  return ready;
}

export async function buildMobi(src: {
  opf: string;
  html: string;
}): Promise<{ mobi: Uint8Array; warnings: string[] }> {
  await loadKindlegen();
  const enc = new TextEncoder();
  const r = globalThis.kindlegenBuild!(
    { "dict.opf": enc.encode(src.opf), "content.html": enc.encode(src.html) },
    "dict.opf",
  );
  if (r.error || !r.mobi)
    throw new Error("kindlegen: " + (r.error ?? "no output"));
  return { mobi: r.mobi, warnings: r.warnings };
}
