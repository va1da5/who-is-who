// Run: node --test tests/   (Node >= 23 strips TypeScript types natively)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseMobi, readZip } from '../src/book.ts'
import { chunkText, extractChunk, mergeEntities, type Entity } from '../src/ai.ts'
import { buildSource, lookupForms } from '../src/dict.ts'

const KG = new URL('../../kindlegen-go/', import.meta.url).pathname

test('parseMobi reads a PalmDOC-compressed kindlegen dictionary', () => {
  const m = parseMobi(new Uint8Array(readFileSync(join(KG, 'testdata/lt-infl/dict.mobi'))))
  const src = readFileSync(join(KG, 'testdata/lt-infl/content.html'), 'utf8')
  const word = /<b>([^<]+)<\/b>/.exec(src)![1]
  assert.ok(m.html.includes(word), `decoded text should contain headword ${word}`)
  assert.equal(m.language, 'lt')
})

test('readZip inflates stored and deflated entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zip-'))
  writeFileSync(join(dir, 'a.txt'), 'hello '.repeat(1000))
  writeFileSync(join(dir, 'b.txt'), 'x')
  execFileSync('zip', ['-q', join(dir, 't.zip'), 'a.txt'], { cwd: dir })
  execFileSync('zip', ['-q', '-0', join(dir, 't.zip'), 'b.txt'], { cwd: dir })
  const z = await readZip(new Uint8Array(readFileSync(join(dir, 't.zip'))))
  assert.equal(new TextDecoder().decode(await z.get('a.txt')!()), 'hello '.repeat(1000))
  assert.equal(new TextDecoder().decode(await z.get('b.txt')!()), 'x')
})

test('chunkText respects the size limit and keeps all text', () => {
  const text = ['short', 'a'.repeat(250), 'b'.repeat(40), 'c'.repeat(40)].join('\n')
  const chunks = chunkText(text, 100)
  assert.ok(chunks.every((c) => c.length <= 100))
  assert.equal(chunks.join('').replace(/\n/g, ''), text.replace(/\n/g, ''))
})

const ent = (name: string, aliases: string[] = [], traits: string[] = [], description = ''): Entity =>
  ({ kind: 'character', name, aliases, traits, description })

test('mergeEntities matches by alias and keeps the first description', () => {
  let known = mergeEntities([], [ent('Frodo Baggins', ['Frodo'], ['hobbit'], 'A hobbit of the Shire.')])
  known = mergeEntities(known, [ent('Frodo', ['Mr. Underhill'], ['hobbit', 'carries a ring'], 'Later description.')])
  assert.equal(known.length, 1)
  assert.deepEqual(known[0].aliases, ['Frodo', 'Mr. Underhill'])
  assert.deepEqual(known[0].traits, ['hobbit', 'carries a ring'])
  assert.equal(known[0].description, 'A hobbit of the Shire.')
})

test('extractChunk requests and returns every kind', async (t) => {
  const e = (name: string) => [{ name, aliases: [], description: '', traits: [] }]
  const reply = { characters: e('Frodo'), locations: e('Shire'), species: e('hobbit'), items: e('Sting'), lore: e('Istari') }
  let request: any
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    request = JSON.parse(init.body as string)
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] })
  })
  const found = await extractChunk({ baseUrl: 'http://x', apiKey: '', model: 'm' }, 'text', [], 'en', new AbortController().signal)
  assert.deepEqual(found.map((f) => `${f.kind}:${f.name}`), ['character:Frodo', 'location:Shire', 'species:hobbit', 'item:Sting', 'lore:Istari'])
  assert.deepEqual(request.response_format.json_schema.schema.required, Object.keys(reply))
})

test('lookupForms adds name parts but skips titles and particles', () => {
  assert.deepEqual(lookupForms(ent('Mr. Ludwig van Beethoven')).sort(), ['Beethoven', 'Ludwig', 'Mr. Ludwig van Beethoven'])
})

test('buildSource output builds with kindlegen-go without warnings', () => {
  const entities = [
    ent('Frodo Baggins', ['Frodo'], ['hobbit'], 'A hobbit <of> the "Shire" & more.'),
    ent('Bilbo Baggins', ['Bilbo'], [], 'Frodo’s older cousin.'),
    { kind: 'location', name: 'Bag End', aliases: [], traits: [], description: 'A hobbit-hole.' } as Entity,
    { kind: 'species', name: 'hobbit', aliases: ['hobbits'], traits: [], description: 'Small folk.' } as Entity,
  ]
  const { opf, html } = buildSource(entities, 'Test Book', 'lt-LT')
  assert.match(opf, /<DictionaryInLanguage>lt</)
  // "Baggins" is shared, so it gets its own entry listing both hobbits.
  assert.match(html, /<idx:orth value="Baggins">.*Frodo Baggins.*<hr\/>.*Bilbo Baggins/)
  assert.match(html, /<idx:orth value="hobbits">.*<i>\(species\)<\/i>/)
  const dir = mkdtempSync(join(tmpdir(), 'dict-'))
  writeFileSync(join(dir, 'dict.opf'), opf)
  writeFileSync(join(dir, 'content.html'), html)
  execFileSync('go', ['run', './cmd/kindlegen', join(dir, 'dict.opf')], { cwd: KG, stdio: 'pipe' })
  const m = parseMobi(new Uint8Array(readFileSync(join(dir, 'dict.mobi'))))
  assert.match(m.html, /A hobbit-hole/)
})
