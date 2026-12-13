import { describe, it, expect } from 'vitest'
import JSZip from 'jszip'
import { extractPptxNotes, repairPptxForPreview } from '../src/features/editor/previews/plugins/pptx-notes'

/**
 * Contract: speaker notes come back in PRESENTATION (play) order — resolved
 * through sldIdLst + rels, never slideN.xml filename order — with domIndex
 * mapping play order onto pptx-preview's filename-sorted DOM. These tests
 * build real OPC zips (jszip) and parse with jsdom's namespace-aware
 * DOMParser, the same engine shape the browser uses.
 */

const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

interface SlideSpec {
  /** Part file number — slide<fileNum>.xml. */
  fileNum: number
  /** Notes paragraphs; omit for a slide with no notesSlide part. */
  notes?: string[]
  /** Inner XML of <p:sld> (p / a / r prefixes declared); default empty. */
  body?: string
}

/** Build a minimal-but-real pptx package. `slides` is in PLAY order. */
async function buildPptx(slides: SlideSpec[], opts?: { extraOverride?: string; extraParts?: Record<string, string> }): Promise<ArrayBuffer> {
  const zip = new JSZip()

  const sldIds = slides
    .map((s, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`)
    .join('')
  zip.file('ppt/presentation.xml',
    `<?xml version="1.0"?>` +
    `<p:presentation xmlns:p="${P_NS}" xmlns:r="${R_NS}">` +
    `<p:sldIdLst>${sldIds}</p:sldIdLst></p:presentation>`)

  const rels = slides
    .map((s, i) => `<Relationship Id="rId${i + 1}" Type="${R_NS}/slide" Target="slides/slide${s.fileNum}.xml"/>`)
    .join('')
  zip.file('ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0"?><Relationships xmlns="${REL_NS}">${rels}</Relationships>`)

  const overrides: string[] = []
  for (const s of slides) {
    const slidePath = `ppt/slides/slide${s.fileNum}.xml`
    zip.file(slidePath, s.body === undefined
      ? `<?xml version="1.0"?><p:sld xmlns:p="${P_NS}"/>`
      : `<?xml version="1.0"?><p:sld xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}">${s.body}</p:sld>`)
    overrides.push(`<Override PartName="/${slidePath}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)

    if (s.notes) {
      zip.file(`ppt/slides/_rels/slide${s.fileNum}.xml.rels`,
        `<?xml version="1.0"?><Relationships xmlns="${REL_NS}">` +
        `<Relationship Id="rId2" Type="${R_NS}/notesSlide" Target="../notesSlides/notesSlide${s.fileNum}.xml"/>` +
        `</Relationships>`)
      const paras = s.notes
        .map((p) => `<a:p>${p.split('\n').map((line) => `<a:r><a:t>${line}</a:t></a:r>`).join('<a:br/>')}</a:p>`)
        .join('')
      zip.file(`ppt/notesSlides/notesSlide${s.fileNum}.xml`,
        `<?xml version="1.0"?>` +
        `<p:notes xmlns:p="${P_NS}" xmlns:a="${A_NS}">` +
        // sldImg placeholder first — must be skipped by the type check.
        `<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp>` +
        `<p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>` +
        `<p:txBody>${paras}</p:txBody></p:sp>` +
        `</p:notes>`)
    }
  }

  for (const [path, xml] of Object.entries(opts?.extraParts ?? {})) zip.file(path, xml)

  zip.file('[Content_Types].xml',
    `<?xml version="1.0"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    overrides.join('') +
    (opts?.extraOverride ?? '') +
    `</Types>`)

  return zip.generateAsync({ type: 'arraybuffer' })
}

describe('extractPptxNotes', () => {
  it('extracts notes per slide, empty string for a slide without notes', async () => {
    const buf = await buildPptx([
      { fileNum: 1, notes: ['first slide notes'] },
      { fileNum: 2 },
      { fileNum: 3, notes: ['third slide notes'] },
    ])
    const { texts, domIndex } = await extractPptxNotes(buf)
    expect(texts).toEqual(['first slide notes', '', 'third slide notes'])
    expect(domIndex).toEqual([0, 1, 2]) // play order == filename order here
  })

  it('follows sldIdLst PLAY order when slides were reordered (not filename order)', async () => {
    // PowerPoint reorders sldIdLst but never renames parts: play order is
    // slide2.xml then slide1.xml.
    const buf = await buildPptx([
      { fileNum: 2, notes: ['now first'] },
      { fileNum: 1, notes: ['now second'] },
    ])
    const { texts, domIndex } = await extractPptxNotes(buf)
    expect(texts).toEqual(['now first', 'now second'])
    // pptx-preview renders filename-sorted: slide1 at DOM 0, slide2 at DOM 1.
    // Play position 0 (slide2.xml) lives at DOM index 1 and vice versa.
    expect(domIndex).toEqual([1, 0])
  })

  it('joins paragraphs with \\n and turns <a:br/> into a newline', async () => {
    const buf = await buildPptx([
      { fileNum: 1, notes: ['para one\nwith break', 'para two'] },
    ])
    const { texts } = await extractPptxNotes(buf)
    expect(texts[0]).toBe('para one\nwith break\npara two')
  })

  it('skips the sldImg placeholder and reads only the body placeholder', async () => {
    // The builder always puts a sldImg sp BEFORE the body sp — reaching the
    // right text at all proves the type check works.
    const buf = await buildPptx([{ fileNum: 1, notes: ['body text'] }])
    const { texts } = await extractPptxNotes(buf)
    expect(texts[0]).toBe('body text')
  })

  it('throws on a package missing presentation.xml (caller treats as "no notes")', async () => {
    const zip = new JSZip()
    zip.file('whatever.txt', 'not a pptx')
    const buf = await zip.generateAsync({ type: 'arraybuffer' })
    await expect(extractPptxNotes(buf)).rejects.toThrow()
  })
})

describe('repairPptxForPreview', () => {
  it('returns null for a consistent package (no re-zip cost)', async () => {
    const buf = await buildPptx([{ fileNum: 1, notes: ['x'] }])
    expect(await repairPptxForPreview(buf)).toBeNull()
  })

  it('drops a dangling Override and returns a rebuilt, loadable buffer', async () => {
    // The in-the-wild WPS shape: Content_Types declares parts that do not
    // exist; pptx-preview's loader then dies silently with 0 slides.
    const buf = await buildPptx(
      [{ fileNum: 1, notes: ['still here'] }],
      { extraOverride: '<Override PartName="/ppt/slideMasters/slideMaster99.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' },
    )
    const repaired = await repairPptxForPreview(buf)
    expect(repaired).not.toBeNull()

    const zip = await JSZip.loadAsync(repaired!)
    const ct = await zip.file('[Content_Types].xml')!.async('text')
    expect(ct).not.toContain('slideMaster99')
    expect(ct).toContain('slide1.xml') // legitimate overrides survive

    // The repaired package still parses end-to-end.
    const { texts } = await extractPptxNotes(repaired!)
    expect(texts).toEqual(['still here'])
  })

  // The in-the-wild Mac PowerPoint 16 shape: a picture whose only image is
  // the SVG extension, no PNG fallback and no r:embed on <a:blip> itself.
  const SVG_NS = 'http://schemas.microsoft.com/office/drawing/2016/SVG/main'
  const svgOnlyPic = (rid: string) =>
    `<p:pic><p:blipFill><a:blip><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">` +
    `<asvg:svgBlip xmlns:asvg="${SVG_NS}" r:embed="${rid}"/></a:ext></a:extLst></a:blip>` +
    `<a:stretch><a:fillRect/></a:stretch></p:blipFill></p:pic>`
  // PNG + SVG: the blip already carries its fallback's embed.
  const pngAndSvgPic = (png: string, svg: string) =>
    `<p:pic><p:blipFill><a:blip r:embed="${png}" cstate="print"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">` +
    `<asvg:svgBlip xmlns:asvg="${SVG_NS}" r:embed="${svg}"/></a:ext></a:extLst></a:blip></p:blipFill></p:pic>`
  const plainPic = (rid: string) => `<p:pic><p:blipFill><a:blip r:embed="${rid}"/></p:blipFill></p:pic>`
  const blipTags = (xml: string) => xml.match(/<a:blip[\s>][^>]*>|<a:blip\/>/g) ?? []

  it('gives an SVG-only picture its svgBlip embed, in slides, layouts and masters', async () => {
    const layout =
      `<?xml version="1.0"?><p:sldLayout xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}">` +
      `${svgOnlyPic('rId9')}</p:sldLayout>`
    const buf = await buildPptx(
      [{ fileNum: 1, notes: ['n'], body: `${svgOnlyPic('rId3')}${plainPic('rId4')}${svgOnlyPic('rId5')}` }],
      { extraParts: { 'ppt/slideLayouts/slideLayout1.xml': layout, 'ppt/slideMasters/slideMaster1.xml': layout.replace(/sldLayout/g, 'sldMaster') } },
    )
    const repaired = await repairPptxForPreview(buf)
    expect(repaired).not.toBeNull()

    const zip = await JSZip.loadAsync(repaired!)
    const slide = await zip.file('ppt/slides/slide1.xml')!.async('text')
    expect(blipTags(slide)).toEqual(['<a:blip r:embed="rId3">', '<a:blip r:embed="rId4"/>', '<a:blip r:embed="rId5">'])
    // the svgBlip itself is left in place
    expect(slide.match(/svgBlip [^>]*r:embed="rId\d"/g)).toHaveLength(2)
    for (const part of ['ppt/slideLayouts/slideLayout1.xml', 'ppt/slideMasters/slideMaster1.xml']) {
      expect(blipTags(await zip.file(part)!.async('text'))).toEqual(['<a:blip r:embed="rId9">'])
    }
    expect((await extractPptxNotes(repaired!)).texts).toEqual(['n'])
  })

  it('leaves a blip that already has r:embed alone (PNG fallback + SVG)', async () => {
    const body = `${pngAndSvgPic('rId2', 'rId3')}${svgOnlyPic('rId6')}`
    const buf = await buildPptx([{ fileNum: 1, body }])
    const zip = await JSZip.loadAsync((await repairPptxForPreview(buf))!)
    const slide = await zip.file('ppt/slides/slide1.xml')!.async('text')
    expect(blipTags(slide)).toEqual(['<a:blip r:embed="rId2" cstate="print">', '<a:blip r:embed="rId6">'])
  })

  it('returns null when every picture already has an embed', async () => {
    const buf = await buildPptx([{ fileNum: 1, body: `${pngAndSvgPic('rId2', 'rId3')}${plainPic('rId4')}` }])
    expect(await repairPptxForPreview(buf)).toBeNull()
  })

  it('fixes dangling overrides and SVG-only pictures in one pass', async () => {
    const buf = await buildPptx(
      [{ fileNum: 1, body: svgOnlyPic('rId3') }],
      { extraOverride: '<Override PartName="/ppt/slideMasters/slideMaster99.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' },
    )
    const zip = await JSZip.loadAsync((await repairPptxForPreview(buf))!)
    expect(await zip.file('[Content_Types].xml')!.async('text')).not.toContain('slideMaster99')
    expect(blipTags(await zip.file('ppt/slides/slide1.xml')!.async('text'))).toEqual(['<a:blip r:embed="rId3">'])
  })
})
