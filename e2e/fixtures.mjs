// Generates the files used by attachment scenarios (no external image/PDF libraries needed).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync, deflateSync } from 'node:zlib'

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

/** RGB PNG from a per-pixel color function. */
function png(w, h, color) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const [r, g, b] = color(x, y)
      const o = y * (w * 3 + 1) + 1 + x * 3
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** Single-page PDF with one text line per entry (Helvetica); no lines = a page without text. */
export function pdf(lines) {
  const text = lines.map((l, i) => `${i === 0 ? '' : '0 -24 Td '}(${l}) Tj`).join(' ')
  const stream = lines.length ? `BT /F1 14 Tf 72 700 Td ${text} ET` : '0 0 1 rg 72 600 200 100 re f'
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/** ZIP archive of `[name, content]` entries, stored or deflated. */
export function zip(entries, { deflate = false } = {}) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const body = deflate ? deflateRawSync(data) : data
    const method = deflate ? 8 : 0
    const nameBuf = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt16LE(0x21, 12)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(body.length, 18)
    lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(method, 10)
    ch.writeUInt16LE(0x21, 14)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(body.length, 20)
    ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    locals.push(lh, nameBuf, body)
    centrals.push(ch, nameBuf)
    offset += 30 + nameBuf.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

export const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const types = (overrides) =>
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides
    .map(([p, t]) => `<Override PartName="/${p}" ContentType="${t}"/>`)
    .join('')}</Types>`
const rootRels = (target) =>
  `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`

/** Word paragraph with one run of `text`. */
export const wp = (text) => `<w:p><w:r><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p>`
/** Word table from rows of cell texts. */
export const wtable = (rows) =>
  `<w:tbl>${rows.map((r) => `<w:tr>${r.map((c) => `<w:tc><w:tcPr/>${wp(c)}</w:tc>`).join('')}</w:tr>`).join('')}</w:tbl>`

/** .docx whose `<w:body>` is `body` (raw WordprocessingML). */
export function docx(body, opts) {
  return zip(
    [
      ['[Content_Types].xml', types([['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml']])],
      ['_rels/.rels', rootRels('word/document.xml')],
      [
        'word/document.xml',
        `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`
      ]
    ],
    opts
  )
}

/** .pptx with `slides` = `{ n, body }` (raw DrawingML shapes) or arrays of paragraph texts numbered from 1. */
export function pptx(slides) {
  const list = slides.map((s, i) => (Array.isArray(s) ? { n: i + 1, body: shape(s) } : s))
  return zip([
    [
      '[Content_Types].xml',
      types(list.map((s) => [`ppt/slides/slide${s.n}.xml`, 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml']))
    ],
    ['_rels/.rels', rootRels('ppt/presentation.xml')],
    ['ppt/presentation.xml', `${XML}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`],
    ...list.map((s) => [
      `ppt/slides/slide${s.n}.xml`,
      `${XML}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>${s.body}</p:spTree></p:cSld></p:sld>`
    ])
  ])
}
/** A text shape with one `<a:p>` per entry. */
export const shape = (paras) =>
  `<p:sp><p:txBody><a:bodyPr/>${paras.map((t) => `<a:p><a:r><a:t>${xmlEsc(t)}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`

const colName = (i) => (i < 26 ? String.fromCharCode(65 + i) : colName(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)))

/**
 * .xlsx from `sheets` = `{ name, rows }`; cells: string (shared string), number, boolean,
 * `{ inline }`, `{ f, v }` (formula with cached value), null (gap). `absolute` writes rels targets
 * as `/xl/...`; `sharedXml` overrides xl/sharedStrings.xml.
 */
export function xlsx(sheets, { absolute = false, sharedXml } = {}) {
  const shared = []
  const sid = (s) => (shared.includes(s) ? shared.indexOf(s) : shared.push(s) - 1)
  const sheetXml = (rows) =>
    `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
      .map(
        (r, ri) =>
          `<row r="${ri + 1}">${r
            .map((c, ci) => {
              const ref = `${colName(ci)}${ri + 1}`
              if (c === null || c === undefined) return ''
              if (typeof c === 'number') return `<c r="${ref}"><v>${c}</v></c>`
              if (typeof c === 'boolean') return `<c r="${ref}" t="b"><v>${c ? 1 : 0}</v></c>`
              if (typeof c === 'string') return `<c r="${ref}" t="s"><v>${sid(c)}</v></c>`
              if ('inline' in c) return `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(c.inline)}</t></is></c>`
              return `<c r="${ref}"><f>${xmlEsc(c.f)}</f><v>${c.v}</v></c>`
            })
            .join('')}</row>`
      )
      .join('')}</sheetData></worksheet>`
  const sheetFiles = sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s.rows)])
  const workbook = `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
    .map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('')}</sheets></workbook>`
  const rels = `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${absolute ? '/xl/' : ''}worksheets/sheet${i + 1}.xml"/>`
    )
    .join('')}</Relationships>`
  const sst =
    sharedXml ??
    `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared
      .map((s) => `<si><t>${xmlEsc(s)}</t></si>`)
      .join('')}</sst>`
  return zip([
    [
      '[Content_Types].xml',
      types([
        ['xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'],
        ...sheetFiles.map(([p]) => [p, 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'])
      ])
    ],
    ['_rels/.rels', rootRels('xl/workbook.xml')],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', rels],
    ['xl/sharedStrings.xml', sst],
    ...sheetFiles
  ])
}

export function writeFixtures(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'blue-circle.png'),
    png(384, 384, (x, y) => ((x - 192) ** 2 + (y - 192) ** 2 <= 132 ** 2 ? [20, 60, 230] : [255, 255, 255]))
  )
  writeFileSync(join(dir, 'red.png'), png(384, 384, () => [230, 20, 20]))
  writeFileSync(
    join(dir, 'project-notes.md'),
    '# Project Falcon\n\n- Launch date: 14 July 2031\n- Budget: 4.2 million euros\n- Lead engineer: Mira Okafor\n- Secret code word: TANGERINE\n'
  )
  writeFileSync(join(dir, 'sales.csv'), 'region,q1,q2\nnorth,120,180\nsouth,90,60\neast,200,210\nwest,50,75\n')
  writeFileSync(join(dir, 'huge.txt'), 'lorem ipsum dolor sit amet '.repeat(6000))
  writeFileSync(join(dir, 'blob.bin'), Buffer.from(Array.from({ length: 5120 }, (_, i) => i % 256)))
  writeFileSync(
    join(dir, 'report.pdf'),
    pdf([
      'Quarterly report: revenue grew 37 percent to 12.4 million dollars.',
      'The internal codename of the product is BLUEBIRD.'
    ])
  )
}
