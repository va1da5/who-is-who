# Who's Who

> **Disclaimer**: This was mostly made with Claude Code.

A browser-only page that turns the book you're reading (EPUB, MOBI, AZW3) into a Kindle
dictionary of its characters, places, species, items and other lore (groups, events, magic,
invented words). On the Kindle, long-press a name or term to get a
spoiler-free reminder of who or what it is.

1. The book is parsed in the browser into plain text (`src/book.ts`).
2. The text is sent in chunks to any OpenAI-compatible chat API, using the user's own key
   (`src/ai.ts`). Connecting lists the endpoint's models (`GET /models`), which checks the
   key, and the user picks a model from a searchable list. Replies use strict structured
   output (`json_schema`). Servers that reject it fall back to `json_object`, then to plain JSON parsing. The connection is saved and restored on every visit. Each request gets the names found so far, so results merge consistently.
   Progress is saved in localStorage after every chunk, so a failed or paused run resumes.
   The open book is kept in IndexedDB (`src/store.ts`), so a page refresh restores the whole session.
   Users can edit, remove and add entries before building.
3. The results go into kindlegen dictionary markup and are built into a `.mobi` by
   [kindlegen-go](../kindlegen-go) compiled to WebAssembly (`src/dict.ts`). Full names,
   aliases and single name parts ("Baggins") are all headwords. A name shared by several
   entities opens one entry listing all of them.

## Develop

```sh
pnpm install
pnpm dev          # http://localhost:5173
pnpm test         # parser, merge and dictionary tests (needs Go and ../kindlegen-go)
pnpm wasm         # rebuild public/kindlegen.wasm from ../kindlegen-go
pnpm build        # static site in dist/, deployable to any static host
```

## Limits

- DRM-protected books and HUFF/CDIC-compressed MOBIs can't be read. Convert them to EPUB first.
- "No spoilers" depends on the prompt: the AI sees the whole book. Descriptions are kept from
  each entity's first appearance. Later chunks only add aliases and short traits.
- The API must allow browser (CORS) requests. OpenAI and OpenRouter do; for Ollama set `OLLAMA_ORIGINS=*`.
- Entry labels ("character", "species", "Also called") are English. Descriptions are in the book's language.
