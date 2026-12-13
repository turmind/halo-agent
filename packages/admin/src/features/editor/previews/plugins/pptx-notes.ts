/**
 * pptx (OPC zip) parsing helpers for the preview plugin: speaker-notes
 * extraction + a repair pass for decks pptx-preview chokes on.
 *
 * `pptx-preview` doesn't expose notes, so we parse them ourselves with jszip +
 * DOMParser. Slide order comes from `ppt/presentation.xml`'s <p:sldIdLst>
 * resolved through the presentation rels — NOT from slideN.xml filename order,
 * which is not guaranteed to match play order.
 *
 * All XML matching is by localName (the files are heavily namespaced;
 * prefix-based querySelector is unreliable across producers).
 */

import JSZip from 'jszip'

const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

/** Direct child elements with the given localName, in document order. */
function childElements(el: Element, localName: string): Element[] {
  const out: Element[] = []
  for (let i = 0; i < el.childNodes.length; i++) {
    const n = el.childNodes[i]
    if (n.nodeType === 1 && (n as Element).localName === localName) out.push(n as Element)
  }
  return out
}

/** All descendant elements with the given localName, in document order. */
function descendants(el: Element, localName: string): Element[] {
  const out: Element[] = []
  const walk = (node: Node) => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const n = node.childNodes[i]
      if (n.nodeType !== 1) continue
      if ((n as Element).localName === localName) out.push(n as Element)
      walk(n)
    }
  }
  walk(el)
  return out
}

/** Resolve a rels Target ("../notesSlides/notesSlide1.xml") against a zip dir. */
function resolveTarget(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1) // absolute OPC part name
  const parts = baseDir.split('/')
  for (const seg of target.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return parts.join('/')
}

/**
 * Full text of one <a:p> paragraph: concatenates every <a:t> in document order
 * (runs split by formatting, fields, …) and turns <a:br/> into '\n'. Style is
 * dropped, characters are not.
 */
function paragraphText(p: Element): string {
  let out = ''
  const walk = (node: Node) => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const n = node.childNodes[i]
      if (n.nodeType !== 1) continue
      const el = n as Element
      if (el.localName === 't') out += el.textContent ?? ''
      else if (el.localName === 'br') out += '\n'
      else walk(el)
    }
  }
  walk(p)
  return out
}

/**
 * Text of the notes body placeholder in a notesSlide document: the <p:sp>
 * whose <p:ph type="body"> — sldImg / slideNum placeholders are skipped by the
 * type check. Paragraphs joined with '\n'.
 */
function notesBodyText(doc: Document): string {
  for (const sp of descendants(doc.documentElement, 'sp')) {
    const ph = descendants(sp, 'ph')[0]
    if (ph?.getAttribute('type') !== 'body') continue
    const txBody = descendants(sp, 'txBody')[0]
    if (!txBody) return ''
    return descendants(txBody, 'p').map(paragraphText).join('\n')
  }
  return ''
}

export interface PptxNotes {
  /** Speaker notes per slide, presentation (play) order; '' = no notes. */
  texts: string[]
  /**
   * DOM child index of each play-order slide in pptx-preview's list render.
   * pptx-preview sorts slides by the number in the part filename (slideN.xml),
   * which diverges from sldIdLst play order once slides have been reordered —
   * PowerPoint reorders sldIdLst but never renames the parts.
   */
  domIndex: number[]
}

/**
 * Extract speaker notes for every slide, in presentation (play) order.
 * Throws on a broken zip / missing presentation parts — callers treat any
 * failure as "no notes".
 */
export async function extractPptxNotes(buf: ArrayBuffer): Promise<PptxNotes> {
  const zip = await JSZip.loadAsync(buf)
  const parser = new DOMParser()
  const readXml = async (path: string): Promise<Document | null> => {
    const file = zip.file(path)
    if (!file) return null
    return parser.parseFromString(await file.async('text'), 'application/xml')
  }

  const pres = await readXml('ppt/presentation.xml')
  const presRels = await readXml('ppt/_rels/presentation.xml.rels')
  if (!pres || !presRels) throw new Error('missing presentation.xml or its rels')

  const relTarget = new Map<string, string>()
  for (const rel of descendants(presRels.documentElement, 'Relationship')) {
    const id = rel.getAttribute('Id')
    const target = rel.getAttribute('Target')
    if (id && target) relTarget.set(id, target)
  }

  const sldIdLst = descendants(pres.documentElement, 'sldIdLst')[0]
  if (!sldIdLst) return { texts: [], domIndex: [] }
  const slidePaths: string[] = []
  for (const sldId of childElements(sldIdLst, 'sldId')) {
    const rId = sldId.getAttributeNS(R_NS, 'id')
    const target = rId ? relTarget.get(rId) : undefined
    if (target) slidePaths.push(resolveTarget('ppt', target))
  }

  const texts: string[] = []
  for (const slidePath of slidePaths) {
    const dir = slidePath.slice(0, slidePath.lastIndexOf('/'))
    const base = slidePath.slice(slidePath.lastIndexOf('/') + 1)
    const rels = await readXml(`${dir}/_rels/${base}.rels`)
    let text = ''
    if (rels) {
      const rel = descendants(rels.documentElement, 'Relationship').find((r) =>
        (r.getAttribute('Type') ?? '').endsWith('/notesSlide'),
      )
      const target = rel?.getAttribute('Target')
      if (target) {
        const notesDoc = await readXml(resolveTarget(dir, target))
        if (notesDoc) text = notesBodyText(notesDoc)
      }
    }
    texts.push(text)
  }

  // Map play order → DOM order (pptx-preview renders sorted by the numeric
  // suffix of the part filename; see PptxNotes.domIndex).
  const fileNum = (p: string) => parseInt(/(\d+)/.exec(p.slice(p.lastIndexOf('/') + 1))?.[0] ?? '1', 10)
  const domOrder = slidePaths.map((p, i) => ({ i, n: fileNum(p) })).sort((a, b) => a.n - b.n)
  const domIndex: number[] = new Array(slidePaths.length)
  domOrder.forEach((entry, pos) => { domIndex[entry.i] = pos })

  return { texts, domIndex }
}

/**
 * Workarounds for decks pptx-preview chokes on, applied before rendering.
 * Both crash spots are missing null checks in pptx-preview; the real fix
 * belongs upstream. Each TypeError is swallowed by its catch-all, so the user
 * sees a truncated or empty deck with no error.
 *
 * 1. Dangling [Content_Types].xml overrides (seen in the wild: a WPS-exported
 *    deck listing 34 slideMaster overrides with a single actual master).
 *    _loadContentTypes does `files[part].async()` with no existence check, so
 *    load() resolves with 0 slides — a silent black rectangle. Fix: drop the
 *    dangling overrides so its loader never touches a missing part.
 * 2. SVG-only pictures (seen in the wild: a Mac PowerPoint 16 export with 14
 *    of them across masters, layouts and slides). The `<a:blip>` has no
 *    `r:embed`; the image is only in an `asvg:svgBlip r:embed` extension,
 *    with no PNG fallback. The p:pic parser reads
 *    `rels[blip.attrs['r:embed']].target` with no check, so the deck stops
 *    after its first slide. Fix: copy the svgBlip's embed onto the blip, so
 *    the SVG becomes the picture (pptx-view re-types its data URL after
 *    rendering).
 *
 * One load, one re-zip. Returns the rebuilt buffer when anything was
 * repaired, or null when nothing needed it (caller keeps the original
 * buffer — no re-zip cost).
 */
export async function repairPptxForPreview(buf: ArrayBuffer): Promise<ArrayBuffer | null> {
  const zip = await JSZip.loadAsync(buf)
  const repaired = (await dropDanglingOverrides(zip)) + (await embedSvgOnlyBlips(zip))
  return repaired ? zip.generateAsync({ type: 'arraybuffer' }) : null
}

/** Repair 1 above; returns the number of overrides dropped. */
async function dropDanglingOverrides(zip: JSZip): Promise<number> {
  const ctPath = '[Content_Types].xml'
  const ctFile = zip.file(ctPath)
  if (!ctFile) return 0
  const doc = new DOMParser().parseFromString(await ctFile.async('text'), 'application/xml')
  const dangling = descendants(doc.documentElement, 'Override').filter((o) => {
    const part = o.getAttribute('PartName')
    return part !== null && !zip.file(part.replace(/^\//, ''))
  })
  if (dangling.length === 0) return 0
  console.warn(`[PptxPreview] repairing ${dangling.length} dangling Content_Types override(s)`)
  for (const o of dangling) o.parentNode?.removeChild(o)
  zip.file(ctPath, new XMLSerializer().serializeToString(doc))
  return dangling.length
}

const PICTURE_PART_RE = /^ppt\/(slides|slideLayouts|slideMasters)\/[^/]+\.xml$/
/** An `<a:blip …>…</a:blip>` with content (a self-closing `<a:blip …/>` has
 *  no extension to borrow from). Regex rather than this file's usual
 *  DOMParser: pptx-preview reads `a:blip` / `r:embed` by these literal
 *  prefixed names, so matching the same strings is the exact test, and only
 *  the blip's start tag changes — the rest of the part stays byte-for-byte. */
const BLIP_RE = /<a:blip((?:\s[^>]*)?)(?<!\/)>([\s\S]*?)<\/a:blip>/g
const SVG_BLIP_EMBED_RE = /<\w+:svgBlip\b[^>]*\sr:embed="([^"]+)"/

/** Repair 2 above; returns the number of blips given an `r:embed`. */
async function embedSvgOnlyBlips(zip: JSZip): Promise<number> {
  let fixed = 0
  for (const path of Object.keys(zip.files).filter((p) => PICTURE_PART_RE.test(p))) {
    const xml = await zip.file(path)!.async('text')
    if (!xml.includes('svgBlip')) continue
    let n = 0
    const out = xml.replace(BLIP_RE, (whole, attrs: string, body: string) => {
      if (/\sr:embed=/.test(attrs)) return whole
      const svg = SVG_BLIP_EMBED_RE.exec(body)
      if (!svg) return whole
      n++
      return `<a:blip r:embed="${svg[1]}"${attrs}>${body}</a:blip>`
    })
    if (n) { zip.file(path, out); fixed += n }
  }
  if (fixed) console.warn(`[PptxPreview] repairing ${fixed} SVG-only picture(s)`)
  return fixed
}
