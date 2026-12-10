// Book parsing: EPUB (zip + OPF spine) and MOBI/AZW3 (PalmDB + PalmDOC) to plain text.

export interface Book {
  title: string
  language: string
  text: string
}

// ---------- ZIP (EPUB container) ----------

export async function readZip(buf: Uint8Array): Promise<Map<string, () => Promise<Uint8Array>>> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('Not a valid EPUB (zip end record not found)')
  const count = dv.getUint16(eocd + 10, true)
  let p = dv.getUint32(eocd + 16, true)
  const files = new Map<string, () => Promise<Uint8Array>>()
  const dec = new TextDecoder()
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Corrupt zip central directory')
    const method = dv.getUint16(p + 10, true)
    const csize = dv.getUint32(p + 20, true)
    const nameLen = dv.getUint16(p + 28, true)
    const extraLen = dv.getUint16(p + 30, true)
    const commentLen = dv.getUint16(p + 32, true)
    const local = dv.getUint32(p + 42, true)
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen))
    p += 46 + nameLen + extraLen + commentLen
    files.set(name, async () => {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true)
      const data = buf.subarray(start, start + csize)
      if (method === 0) return data
      if (method !== 8) throw new Error(`Unsupported zip compression method ${method} in ${name}`)
      const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
      return new Uint8Array(await new Response(stream).arrayBuffer())
    })
  }
  return files
}

// ---------- MOBI ----------

export function palmdocDecompress(src: Uint8Array): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < src.length;) {
    const c = src[i++]
    if (c >= 1 && c <= 8) {
      for (let k = 0; k < c && i < src.length; k++) out.push(src[i++])
    } else if (c < 0x80) {
      out.push(c)
    } else if (c >= 0xc0) {
      out.push(0x20, c ^ 0x80)
    } else {
      const v = ((c << 8) | src[i++]) & 0x3fff
      const dist = v >> 3
      const len = (v & 7) + 3
      for (let k = 0; k < len; k++) out.push(out[out.length - dist])
    }
  }
  return Uint8Array.from(out)
}

// Size of the trailing entries kindlegen appends to each text record (extra data flags).
function trailingSize(rec: Uint8Array, flags: number): number {
  let num = 0
  for (let f = flags >> 1; f; f >>= 1) {
    if (!(f & 1)) continue
    let size = 0, shift = 0, pos = rec.length - num
    for (;;) {
      const v = rec[--pos]
      size |= (v & 0x7f) << shift
      shift += 7
      if (v & 0x80 || shift >= 28 || pos === 0) break
    }
    num += size
  }
  if (flags & 1) num += (rec[rec.length - num - 1] & 3) + 1
  return num
}

// Windows LCID primary language -> ISO code, for MOBIs without an EXTH 524 language string.
const LCID: Record<number, string> = {
  4: 'zh', 5: 'cs', 6: 'da', 7: 'de', 8: 'el', 9: 'en', 10: 'es', 11: 'fi', 12: 'fr', 14: 'hu',
  16: 'it', 17: 'ja', 18: 'ko', 19: 'nl', 20: 'no', 21: 'pl', 22: 'pt', 24: 'ro', 25: 'ru',
  29: 'sv', 31: 'tr', 34: 'uk', 38: 'lv', 39: 'lt',
}

export function parseMobi(buf: Uint8Array): { title: string; language: string; html: string } {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const nrec = dv.getUint16(76)
  const off = (i: number) => dv.getUint32(78 + i * 8)
  const record = (i: number) => buf.subarray(off(i), i + 1 < nrec ? off(i + 1) : buf.length)
  const r0 = record(0)
  const h = new DataView(r0.buffer, r0.byteOffset, r0.byteLength)
  const compression = h.getUint16(0)
  const textRecords = h.getUint16(8)
  if (h.getUint16(12) !== 0) throw new Error('This book is DRM-protected and cannot be read')
  if (compression === 17480) throw new Error('HUFF/CDIC compressed MOBI is not supported; convert it to EPUB first (e.g. with Calibre)')
  if (compression !== 1 && compression !== 2) throw new Error(`Unknown MOBI compression ${compression}`)
  if (String.fromCharCode(...r0.subarray(16, 20)) !== 'MOBI') throw new Error('Not a MOBI file')
  const headerLen = h.getUint32(20)
  const encoding = h.getUint32(28) === 65001 ? 'utf-8' : 'windows-1252'
  const extraFlags = headerLen >= 0xe4 ? h.getUint16(0xf2) : 0
  const dec = new TextDecoder(encoding)

  let title = dec.decode(r0.subarray(h.getUint32(0x54), h.getUint32(0x54) + h.getUint32(0x58)))
  let language = LCID[h.getUint32(0x5c) & 0xff] ?? ''
  if (h.getUint32(0x80) & 0x40) {
    let p = 16 + headerLen
    const n = h.getUint32(p + 8)
    p += 12
    for (let k = 0; k < n; k++) {
      const type = h.getUint32(p), len = h.getUint32(p + 4)
      const val = dec.decode(r0.subarray(p + 8, p + len))
      if (type === 503) title = val
      if (type === 524) language = val
      p += len
    }
  }

  const parts: Uint8Array[] = []
  for (let i = 1; i <= textRecords && i < nrec; i++) {
    const rec = record(i)
    const body = rec.subarray(0, rec.length - trailingSize(rec, extraFlags))
    parts.push(compression === 2 ? palmdocDecompress(body) : body)
  }
  const all = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) { all.set(p, o); o += p.length }
  return { title, language, html: dec.decode(all) }
}

// ---------- HTML -> text ----------

export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  doc.querySelectorAll('script,style').forEach((e) => e.remove())
  doc.querySelectorAll('p,div,br,li,h1,h2,h3,h4,h5,h6,tr,blockquote').forEach((e) => e.append('\n'))
  return (doc.body?.textContent ?? '').replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()
}

// ---------- EPUB ----------

export async function parseEpub(buf: Uint8Array): Promise<Book> {
  const zip = await readZip(buf)
  const dec = new TextDecoder()
  const read = async (path: string) => {
    const f = zip.get(path) ?? zip.get(decodeURIComponent(path))
    if (!f) throw new Error(`EPUB is missing ${path}`)
    return dec.decode(await f())
  }
  const xml = (s: string) => new DOMParser().parseFromString(s, 'application/xml')
  const container = xml(await read('META-INF/container.xml'))
  const opfPath = container.querySelector('rootfile')?.getAttribute('full-path')
  if (!opfPath) throw new Error('EPUB container.xml has no rootfile')
  if (zip.has('META-INF/encryption.xml') && (await read('META-INF/encryption.xml')).includes('EncryptedData')) {
    throw new Error('This book is DRM-protected and cannot be read')
  }
  const opf = xml(await read(opfPath))
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const byTag = (tag: string) => opf.getElementsByTagNameNS('*', tag)[0]?.textContent?.trim() ?? ''
  const manifest = new Map<string, string>()
  for (const item of opf.getElementsByTagNameNS('*', 'item')) {
    manifest.set(item.getAttribute('id') ?? '', item.getAttribute('href') ?? '')
  }
  const texts: string[] = []
  for (const ref of opf.getElementsByTagNameNS('*', 'itemref')) {
    const href = manifest.get(ref.getAttribute('idref') ?? '')
    if (!href) continue
    texts.push(htmlToText(await read(new URL(href, 'z:/' + base).pathname.slice(1))))
  }
  return { title: byTag('title'), language: byTag('language'), text: texts.join('\n\n') }
}

export async function parseBook(file: File): Promise<Book> {
  const buf = new Uint8Array(await file.arrayBuffer())
  if (/\.epub$/i.test(file.name)) return parseEpub(buf)
  const m = parseMobi(buf)
  return { title: m.title, language: m.language, text: htmlToText(m.html) }
}
