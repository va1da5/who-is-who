import { useEffect, useRef, useState } from "react";
import { parseBook, type Book } from "./book";
import {
  chunkText,
  extractChunk,
  listModels,
  mergeEntities,
  type AiSettings,
  type Entity,
} from "./ai";
import { buildMobi, buildSource } from "./dict";
import { idbGet, idbSet } from "./store";

interface Progress {
  next: number;
  entities: Entity[];
}

const load = <T,>(k: string, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "") as T;
  } catch {
    return fallback;
  }
};
const save = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage full or blocked: progress just isn't kept */
  }
};

function download(data: BlobPart, name: string, type: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Saved runs are keyed by the text and chunk size, so a failed or paused run resumes on reload.
const keyFor = (text: string, chunkChars: number) =>
  `progress:${text.length}|${text.slice(0, 100)}|${chunkChars}`;

// Review sections, in display order: heading and the noun on the "Add" button.
const SECTIONS: [Entity["kind"], string, string][] = [
  ["character", "Characters", "character"],
  ["location", "Places", "place"],
  ["species", "Species", "species"],
  ["item", "Items", "item"],
  ["lore", "Lore", "lore"],
];

// editingIdx value for the form that adds a new entity.
const NEW = -1;

const safeName = (s: string) =>
  s
    .replace(/[^\p{L}\p{N} _-]+/gu, "")
    .trim()
    .slice(0, 80) || "book";

export default function App() {
  const [settings, setSettings] = useState<AiSettings & { chunkChars: number }>(
    () => ({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "",
      chunkChars: 40000,
      ...load<Partial<AiSettings & { chunkChars: number }>>("settings", {}),
    }),
  );
  const [book, setBook] = useState<Book | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [modelQuery, setModelQuery] = useState(settings.model);
  // Saved settings reconnect on load, so later visits and other books skip setup.
  const [connecting, setConnecting] = useState(
    () => !!settings.apiKey || !settings.baseUrl.includes("api.openai.com"),
  );
  const reconnectOnLoad = useRef(connecting);
  const [connError, setConnError] = useState("");
  const [editing, setEditing] = useState(!settings.apiKey);
  const [dragging, setDragging] = useState(false);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [draft, setDraft] = useState<{
    kind: Entity["kind"];
    name: string;
    aliases: string;
    description: string;
    traits: string;
  } | null>(null);

  useEffect(() => save("settings", settings), [settings]);

  // The open book (with title/language edits) is kept in IndexedDB so a refresh restores the session;
  // its analysis progress is already saved per book in localStorage.
  const pickedBook = useRef(false);
  useEffect(() => {
    if (book)
      idbSet("book", book).catch(() => {
        /* storage blocked: session just isn't kept */
      });
  }, [book]);
  useEffect(() => {
    idbGet<Book>("book")
      .then((b) => {
        if (!b?.text || pickedBook.current) return;
        setBook(b);
        setProgress(
          load<Progress | null>(keyFor(b.text, settings.chunkChars), null),
        );
      })
      .catch(() => {});
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- once, on load
  }, []);

  function connect() {
    setConnecting(true);
    setConnError("");
    void checkConnection(settings);
  }

  async function checkConnection(s: typeof settings) {
    try {
      const ids = await listModels(s);
      const model = ids.includes(s.model) ? s.model : "";
      setModels(ids);
      setModelQuery(model);
      setSettings({ ...s, model });
      setEditing(false);
    } catch (e) {
      setModels([]);
      setEditing(true);
      setConnError(
        (e as Error).message +
          "\nCheck the URL and key. A local server must allow browser requests (CORS).",
      );
    } finally {
      setConnecting(false);
    }
  }

  useEffect(() => {
    if (reconnectOnLoad.current) void checkConnection(settings);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs once, with the settings saved at load
  }, []);

  const chunks = book
    ? chunkText(book.text, Math.max(2000, settings.chunkChars || 40000))
    : [];
  const bookKey = book ? keyFor(book.text, settings.chunkChars) : "";

  async function onFile(file: File | undefined) {
    if (!file) return;
    if (!/\.(epub|mobi|azw3?|prc)$/i.test(file.name)) {
      setError("Choose an EPUB, MOBI or AZW3 file.");
      return;
    }
    pickedBook.current = true;
    setError("");
    setBook(null);
    setProgress(null);
    setStatus("Reading book…");
    try {
      const b = await parseBook(file);
      if (b.text.length < 100)
        throw new Error("No readable text found in this book");
      setBook({
        ...b,
        title: b.title || file.name.replace(/\.\w+$/, ""),
        language: (b.language || "en").toLowerCase(),
      });
      setProgress(
        load<Progress | null>(keyFor(b.text, settings.chunkChars), null),
      );
      setStatus("");
    } catch (e) {
      setStatus("");
      setError((e as Error).message);
    }
  }

  async function run() {
    if (!book) return;
    if (!models.length || !settings.model) {
      setError("Connect to an AI service and choose a model first.");
      return;
    }
    setError("");
    setRunning(true);
    setEditingIdx(null);
    const ctrl = new AbortController();
    abort.current = ctrl;
    let p: Progress = progress ?? { next: 0, entities: [] };
    try {
      for (; p.next < chunks.length; ) {
        setStatus(`Analyzing part ${p.next + 1} of ${chunks.length}…`);
        const found = await extractChunk(
          settings,
          chunks[p.next],
          p.entities,
          book.language,
          ctrl.signal,
        );
        p = {
          ...p,
          next: p.next + 1,
          entities: mergeEntities(p.entities, found),
        };
        setProgress(p);
        save(bookKey, p);
      }
      setStatus("Done. Review the list, then build the dictionary.");
    } catch (e) {
      setStatus("");
      if (!ctrl.signal.aborted)
        setError(
          `${(e as Error).message}\nProgress is saved; press Resume to continue.`,
        );
    } finally {
      setRunning(false);
    }
  }

  // Replaces entity i (NEW appends, null removes) and saves, so edits survive reloads and resumes.
  function updateEntity(i: number, e: Entity | null) {
    if (!progress) return;
    const entities = !e
      ? progress.entities.filter((_, j) => j !== i)
      : i === NEW
        ? [...progress.entities, e]
        : progress.entities.map((x, j) => (j === i ? e : x));
    const p = { ...progress, entities };
    setProgress(p);
    save(bookKey, p);
    setEditingIdx(null);
  }

  function saveDraft(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (editingIdx === null || !draft || !draft.name.trim()) return;
    const split = (v: string, sep: RegExp) => [
      ...new Set(
        v
          .split(sep)
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ];
    updateEntity(editingIdx, {
      kind: draft.kind,
      name: draft.name.trim(),
      aliases: split(draft.aliases, /,/),
      description: draft.description.trim(),
      traits: split(draft.traits, /\n/),
    });
  }

  async function build() {
    if (!book || !progress) return;
    setError("");
    setStatus("Building dictionary…");
    try {
      const src = buildSource(progress.entities, book.title, book.language);
      const { mobi, warnings } = await buildMobi(src);
      download(
        mobi as BlobPart,
        `${safeName(book.title)} - glossary.mobi`,
        "application/x-mobipocket-ebook",
      );
      setStatus(
        `Built ${src.entryCount} lookup entries.${warnings.length ? " Warnings: " + warnings.join("; ") : ""}`,
      );
    } catch (e) {
      setStatus("");
      setError((e as Error).message);
    }
  }

  const set =
    (k: keyof typeof settings) => (e: React.ChangeEvent<HTMLInputElement>) => {
      if (k !== "chunkChars")
        return setSettings({ ...settings, [k]: e.target.value });
      const chunkChars = Number(e.target.value);
      setSettings({ ...settings, chunkChars });
      if (book)
        setProgress(load<Progress | null>(keyFor(book.text, chunkChars), null));
    };

  const editForm = (d: NonNullable<typeof draft>) => (
    <form
      className="edit"
      onSubmit={saveDraft}
      onKeyDown={(ev) => ev.key === "Escape" && setEditingIdx(null)}
    >
      <label>
        Name
        <input
          value={d.name}
          onChange={(ev) => setDraft({ ...d, name: ev.target.value })}
          required
          autoFocus
        />
      </label>
      <label>
        Also called (comma separated)
        <input
          value={d.aliases}
          onChange={(ev) => setDraft({ ...d, aliases: ev.target.value })}
        />
      </label>
      <label>
        Description
        <textarea
          rows={3}
          value={d.description}
          onChange={(ev) => setDraft({ ...d, description: ev.target.value })}
        />
      </label>
      <label>
        Traits (one per line)
        <textarea
          rows={3}
          value={d.traits}
          onChange={(ev) => setDraft({ ...d, traits: ev.target.value })}
        />
      </label>
      <div className="row">
        <button type="submit">Save</button>
        <button
          type="button"
          className="secondary"
          onClick={() => setEditingIdx(null)}
        >
          Cancel
        </button>
      </div>
    </form>
  );

  const done = progress && progress.next >= chunks.length;
  const list = progress?.entities.map((e, i) => ({ e, i })) ?? [];

  return (
    <main>
      <header>
        <h1>Who's Who</h1>
        <p>
          Turn the book you're reading into a Kindle dictionary of its
          characters, places, species, items and lore. Highlight a name or term
          on your Kindle to get a spoiler-free reminder of who or what it is.
        </p>
      </header>

      {editing ? (
        <section className="card">
          <h2>AI connection</h2>
          <p className="hint">
            Any OpenAI-compatible API (OpenAI, OpenRouter, a local Ollama or LM
            Studio…). Your key is saved only in this browser and is sent only to
            the URL below.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              connect();
            }}
          >
            <label>
              API base URL
              <input
                value={settings.baseUrl}
                onChange={set("baseUrl")}
                placeholder="https://api.openai.com/v1"
                required
              />
            </label>
            <label>
              API key
              <input
                type="password"
                value={settings.apiKey}
                onChange={set("apiKey")}
                placeholder="sk-… (leave empty for local servers)"
                autoComplete="off"
              />
            </label>
            <div className="row">
              <button
                type="submit"
                disabled={connecting || !settings.baseUrl.trim()}
              >
                {connecting ? "Connecting…" : "Connect"}
              </button>
            </div>
          </form>
          {connError && (
            <p className="error" role="alert">
              {connError}
            </p>
          )}
        </section>
      ) : (
        <section className="card connected">
          <div className="conn-head">
            <span className="dot" aria-hidden="true" />
            <span>
              {models.length ? "Connected to" : "Connecting to"}{" "}
              <b>{settings.baseUrl.replace(/^\w+:\/\//, "").split("/")[0]}</b>
            </span>
            <button
              className="link"
              onClick={() => setEditing(true)}
              disabled={running}
            >
              Change
            </button>
          </div>
          <div className="conn-fields">
            <label>
              Model
              <input
                list="model-list"
                value={modelQuery}
                placeholder={`Search ${models.length} models…`}
                disabled={running || connecting}
                aria-invalid={!!modelQuery && !settings.model}
                autoComplete="off"
                spellCheck={false}
                onFocus={(e) => e.target.select()}
                onChange={(e) => {
                  setModelQuery(e.target.value);
                  setSettings({
                    ...settings,
                    model: models.includes(e.target.value)
                      ? e.target.value
                      : "",
                  });
                }}
              />
              <datalist id="model-list">
                {models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
              {modelQuery && !settings.model && (
                <span className="field-error">Pick a model from the list</span>
              )}
            </label>
            <label>
              Characters per request
              <input
                type="number"
                min={2000}
                step={1000}
                value={settings.chunkChars}
                onChange={set("chunkChars")}
                disabled={running}
              />
            </label>
          </div>
        </section>
      )}

      <section className="card">
        <h2>1. Your book</h2>
        <label
          className={`dropzone${dragging ? " dragging" : ""}${book ? " compact" : ""}${running ? " disabled" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (!running) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!running) void onFile(e.dataTransfer.files[0]);
          }}
        >
          <input
            type="file"
            accept=".epub,.mobi,.azw,.azw3,.prc"
            disabled={running}
            onChange={(e) => {
              void onFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true">
            <path
              fill="currentColor"
              d="M6 2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm8 1.5V8h4.5L14 3.5ZM12 10l-4 4h3v4h2v-4h3l-4-4Z"
            />
          </svg>
          <span className="dz-title">
            {book
              ? "Drop another book or click to replace"
              : "Drop your book here"}
          </span>
          {!book && (
            <span className="dz-sub">
              or click to choose · EPUB, MOBI, AZW3 · stays on your device until
              analysis
            </span>
          )}
        </label>
        {book && (
          <div className="book">
            <label>
              Title
              <input
                value={book.title}
                onChange={(e) => setBook({ ...book, title: e.target.value })}
              />
            </label>
            <label>
              Language
              <input
                value={book.language}
                onChange={(e) =>
                  setBook({
                    ...book,
                    language: e.target.value.trim().toLowerCase(),
                  })
                }
                placeholder="en"
              />
            </label>
            <p className="hint">
              {Math.round(book.text.split(/\s+/).length / 1000)}k words ·{" "}
              {chunks.length} request{chunks.length === 1 ? "" : "s"} · about{" "}
              {Math.round(book.text.length / 4000)}k input tokens. The language
              must match the book's so the Kindle offers this dictionary for it.
            </p>
          </div>
        )}
      </section>

      {book && (
        <section className="card">
          <h2>2. Find characters, places &amp; lore</h2>
          <div className="row">
            {!running && !done && (
              <button onClick={run}>
                {progress?.next
                  ? `Resume (${progress.next}/${chunks.length})`
                  : "Analyze book"}
              </button>
            )}
            {running && (
              <button onClick={() => abort.current?.abort()}>Pause</button>
            )}
            {progress && !running && (
              <button
                className="secondary"
                onClick={() => {
                  localStorage.removeItem(bookKey);
                  setProgress(null);
                }}
              >
                Start over
              </button>
            )}
          </div>
          {progress && <progress value={progress.next} max={chunks.length} />}
        </section>
      )}

      {status && (
        <p className="status" role="status">
          {status}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      {book && progress && (progress.entities.length > 0 || done) && (
        <section className="card">
          <h2>3. Review &amp; build</h2>
          <div className="row">
            <button
              onClick={build}
              disabled={running || !progress.entities.length}
            >
              Build Kindle dictionary
            </button>
            <button
              className="secondary"
              onClick={() =>
                download(
                  JSON.stringify(progress.entities, null, 2),
                  `${safeName(book.title)} - glossary.json`,
                  "application/json",
                )
              }
            >
              Download JSON
            </button>
          </div>
          <p className="hint">
            Copy the .mobi to your Kindle's <code>documents/dictionaries</code>{" "}
            folder over USB. Then long-press a name or term in the book, tap the
            dictionary name in the pop-up and choose this one.
          </p>
          {SECTIONS.map(([kind, heading, noun]) => (
            <div key={kind}>
              <h3>
                {heading} ({list.filter((x) => x.e.kind === kind).length})
              </h3>
              <ul className="entities">
                {list
                  .filter((x) => x.e.kind === kind)
                  .map(({ e, i }) => (
                    <li key={i}>
                      {editingIdx === i && draft ? (
                        editForm(draft)
                      ) : (
                        <>
                          {!running && (
                            <div className="item-actions">
                              <button
                                className="icon"
                                title="Edit"
                                aria-label={`Edit ${e.name}`}
                                onClick={() => {
                                  setEditingIdx(i);
                                  setDraft({
                                    kind: e.kind,
                                    name: e.name,
                                    aliases: e.aliases.join(", "),
                                    description: e.description,
                                    traits: e.traits.join("\n"),
                                  });
                                }}
                              >
                                ✎
                              </button>
                              <button
                                className="icon"
                                title="Remove"
                                aria-label={`Remove ${e.name}`}
                                onClick={() => updateEntity(i, null)}
                              >
                                ×
                              </button>
                            </div>
                          )}
                          <b>{e.name}</b>
                          {e.aliases.length > 0 && (
                            <span className="aka">
                              {" "}
                              ({e.aliases.join(", ")})
                            </span>
                          )}
                          {e.description && <div>{e.description}</div>}
                          {e.traits.length > 0 && (
                            <div className="traits">{e.traits.join(" · ")}</div>
                          )}
                        </>
                      )}
                    </li>
                  ))}
                {editingIdx === NEW && draft?.kind === kind && (
                  <li>{editForm(draft)}</li>
                )}
              </ul>
              {!running && !(editingIdx === NEW && draft?.kind === kind) && (
                <button
                  className="add secondary"
                  onClick={() => {
                    setEditingIdx(NEW);
                    setDraft({
                      kind,
                      name: "",
                      aliases: "",
                      description: "",
                      traits: "",
                    });
                  }}
                >
                  + Add {noun}
                </button>
              )}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
