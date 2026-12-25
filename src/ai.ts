// Glossary extraction (characters, places, species, items, lore) through any OpenAI-compatible chat completions API.

// Entity kind -> its list's key in the AI reply.
const REPLY_KEYS = { character: 'characters', location: 'locations', species: 'species', item: 'items', lore: 'lore' } as const
type Kind = keyof typeof REPLY_KEYS
type Reply = Partial<Record<(typeof REPLY_KEYS)[Kind], Partial<Entity>[]>>

export interface Entity {
  kind: Kind
  name: string
  aliases: string[]
  description: string
  traits: string[]
}

export interface AiSettings {
  baseUrl: string
  apiKey: string
  model: string
}

export function chunkText(text: string, maxChars: number): string[] {
  const chunks: string[] = []
  let cur = ''
  for (const para of text.split('\n')) {
    if (cur && cur.length + para.length > maxChars) { chunks.push(cur); cur = '' }
    // A single huge paragraph is hard-split so no chunk blows the context window.
    for (let p = para; p; p = p.slice(maxChars)) {
      cur += (cur ? '\n' : '') + p.slice(0, maxChars)
      if (p.length > maxChars) { chunks.push(cur); cur = '' }
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

// Roomy enough that looks mentioned in later chunks still fit beside earlier traits.
const MAX_TRAITS = 12

// Merges newly extracted entities into the known list, matching on name or any alias.
export function mergeEntities(known: Entity[], found: Entity[]): Entity[] {
  const out = known.map((e) => ({ ...e, aliases: [...e.aliases], traits: [...e.traits] }))
  for (const f of found) {
    if (!f.name?.trim()) continue
    const keys = new Set([f.name, ...f.aliases].map(norm))
    const hit = out.find((e) => e.kind === f.kind && [e.name, ...e.aliases].some((n) => keys.has(norm(n))))
    if (!hit) { out.push({ ...f, aliases: [...new Set(f.aliases)].filter((a) => norm(a) !== norm(f.name)) }); continue }
    for (const a of [f.name, ...f.aliases]) {
      if (![hit.name, ...hit.aliases].some((n) => norm(n) === norm(a))) hit.aliases.push(a)
    }
    // Keep the first-introduction description: later chunks are where spoilers live.
    if (!hit.description) hit.description = f.description
    for (const t of f.traits) {
      if (hit.traits.length < MAX_TRAITS && !hit.traits.some((x) => norm(x) === norm(t))) hit.traits.push(t)
    }
  }
  return out
}

function systemPrompt(language: string) {
  return `You build a spoiler-free "who's who" glossary for readers of a novel. You get one excerpt of the book at a time.
Extract what a reader may need reminding of from the excerpt, each entity in exactly one category:
- "characters": named people and other individuals, including named animals.
- "locations": named places, buildings, cities, ships, realms.
- "species": species, races, peoples, creatures and plants that are invented or have a special meaning in this book. Skip ordinary ones (humans, dogs, oaks).
- "items": unique or significant objects: named weapons, artifacts, relics, books, potions, devices. Skip everyday objects.
- "lore": anything else specific to the book's world: organizations, houses, religions, ranks, magic, technology, historical events, legends, customs, invented words. Skip terms an ordinary dictionary explains.
Leave a category empty if the excerpt has nothing for it; realistic novels often have no species or lore.

STRICT NO-SPOILER RULES:
- Describe each entity only as the reader first meets it: identity, role, occupation, relationships, appearance, personality; for species, items and lore, what it is and what it is commonly known for at that point.
- If an object's true nature, power or owner is revealed later, describe only what is known when it first appears.
- Never mention deaths, betrayals, twists, secret identities, revelations, fates, outcomes or anything that happens later in the plot.
- Traits are short, stable facts (e.g. "red-haired", "Anna's older brother", "ship's cook"), never events.

CHARACTERS' LOOKS (readers rely on these to picture who is who):
- Whenever the excerpt describes a character's looks, record them: age, build, height, hair, eyes, skin, face, scars or other distinguishing marks, typical clothing, voice, mannerisms.
- Put the most recognizable feature in the description and each other one in its own trait, looks before other traits.
- For a KNOWN character, add looks the excerpt newly describes as traits.
- Use only what the text states; never guess looks or fill them in from films or your own knowledge of the book.
- Leave out changes to a character's looks caused by the plot (new injuries, transformations, ageing) and any disguise that gives away who someone is.

Other rules:
- Skip unnamed or trivial mentions (e.g. "the waiter"). Real-world famous places mentioned only in passing can be skipped.
- "aliases" are other names, nicknames, surnames or titles used for the same entity, spelled exactly as in the text. For species and other common nouns, use the singular as the name and add the plural and other forms found in the text as aliases.
- If an entity is in the KNOWN list, use exactly its known name and category; include it only if the excerpt adds new aliases or new non-spoiler traits.
- Write descriptions and traits in the book's language (${language || 'same as the excerpt'}). Description: 1-2 sentences.

Reply with JSON only, in this shape:
{${Object.values(REPLY_KEYS).map((k) => `"${k}":[{"name":"","aliases":[],"description":"","traits":[]}]`).join(',')}}`
}

const strings = { type: 'array', items: { type: 'string' } }
const entitySchema = {
  type: 'object',
  properties: { name: { type: 'string' }, aliases: strings, description: { type: 'string' }, traits: strings },
  required: ['name', 'aliases', 'description', 'traits'],
  additionalProperties: false,
}
// Strict structured output: the API itself guarantees replies match this schema.
const RESPONSE_FORMATS = [
  {
    type: 'json_schema',
    json_schema: {
      name: 'glossary',
      strict: true,
      schema: {
        type: 'object',
        properties: Object.fromEntries(Object.values(REPLY_KEYS).map((k) => [k, { type: 'array', items: entitySchema }])),
        required: Object.values(REPLY_KEYS),
        additionalProperties: false,
      },
    },
  },
  { type: 'json_object' },
  undefined,
]

function parseJson(s: string): Reply {
  const start = s.indexOf('{'), end = s.lastIndexOf('}')
  if (start < 0 || end < start) throw new Error('AI reply contained no JSON: ' + s.slice(0, 200))
  return JSON.parse(s.slice(start, end + 1))
}

const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x: string) => x.trim()) : [])

function toEntities(list: Partial<Entity>[] | undefined, kind: Entity['kind']): Entity[] {
  return (list ?? []).filter((e) => typeof e?.name === 'string' && e.name.trim()).map((e) => ({
    kind,
    name: e.name!.trim(),
    aliases: strList(e.aliases),
    description: typeof e.description === 'string' ? e.description.trim() : '',
    traits: strList(e.traits),
  }))
}

const endpoint = (s: AiSettings, path: string) => s.baseUrl.trim().replace(/\/+$/, '') + path
const authHeader = (s: AiSettings): Record<string, string> => (s.apiKey ? { Authorization: `Bearer ${s.apiKey.trim()}` } : {})

// Lists the endpoint's models; a successful call doubles as the connection check.
export async function listModels(s: AiSettings, signal?: AbortSignal): Promise<string[]> {
  const res = await fetch(endpoint(s, '/models'), { headers: authHeader(s), signal })
  if (!res.ok) throw new Error(`Could not connect (${res.status}): ${(await res.text()).slice(0, 200)}`)
  const ids = ((await res.json())?.data ?? []).map((m: { id?: unknown }) => m?.id).filter((id: unknown) => typeof id === 'string')
  if (!ids.length) throw new Error('Connected, but the API returned no models')
  return ids.sort()
}

// Per endpoint: index into RESPONSE_FORMATS of the strongest format it accepted, so later requests skip rejected ones.
const formatLevel = new Map<string, number>()

async function chat(s: AiSettings, messages: object[], signal: AbortSignal): Promise<string> {
  const url = endpoint(s, '/chat/completions')
  let level = formatLevel.get(url) ?? 0
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', ...authHeader(s) },
      body: JSON.stringify({
        model: s.model,
        messages,
        temperature: 0.2,
        ...(RESPONSE_FORMATS[level] ? { response_format: RESPONSE_FORMATS[level] } : {}),
      }),
    })
    if (res.ok) {
      const data = await res.json()
      const msg = data?.choices?.[0]?.message
      if (msg?.refusal) throw new Error('The model refused: ' + msg.refusal)
      const content = msg?.content
      if (typeof content !== 'string') throw new Error('Unexpected API reply: ' + JSON.stringify(data).slice(0, 300))
      return content
    }
    const body = await res.text()
    // Not every OpenAI-compatible server supports json_schema (or response_format at all): step down.
    if (res.status === 400 && level < RESPONSE_FORMATS.length - 1) { formatLevel.set(url, ++level); continue }
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
      continue
    }
    throw new Error(`API error ${res.status}: ${body.slice(0, 300)}`)
  }
}

export async function extractChunk(
  s: AiSettings, chunk: string, known: Entity[], language: string, signal: AbortSignal,
): Promise<Entity[]> {
  const knownList = known.map((e) => `${REPLY_KEYS[e.kind]}: ${e.name}${e.aliases.length ? ` (${e.aliases.join(', ')})` : ''}`).join('\n')
  const reply = await chat(s, [
    { role: 'system', content: systemPrompt(language) },
    { role: 'user', content: `KNOWN:\n${knownList || '(none yet)'}\n\nEXCERPT:\n${chunk}` },
  ], signal)
  const json = parseJson(reply)
  return (Object.keys(REPLY_KEYS) as Kind[]).flatMap((kind) => toEntities(json[REPLY_KEYS[kind]], kind))
}
