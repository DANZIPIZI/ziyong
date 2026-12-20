/**
 * Zero-dependency pure-JS PDF 1.4 generator for JPEG slide decks.
 *
 * Features:
 *  - Lossless direct JPEG (/DCTDecode) stream embedding
 *  - Exact aspect-ratio preserving slide page sizing (PowerPoint 540pt height standard)
 *  - Full UTF-16BE PDF Outlines (clickable chapter/courseware bookmarks with Chinese support)
 *  - UTF-16BE PDF Document Info metadata (/Title, /Creator, /Producer, /CreationDate)
 *  - Byte-exact xref table (works cleanly in Chrome, Edge, Adobe Reader, WPS, Foxit, Preview)
 */

const textEncoder = new TextEncoder();

function asciiBytes(str) {
  return textEncoder.encode(str);
}

/**
 * Encode any Unicode string (including Chinese / CJK / emoji) as a PDF UTF-16BE hex string: <FEFF...>
 */
function encodePdfUtf16Hex(str) {
  const s = String(str || '');
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    hex += code.toString(16).toUpperCase().padStart(4, '0');
  }
  return `<${hex}>`;
}

function formatPdfDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `D:${date.getFullYear()}` +
    `${pad(date.getMonth() + 1)}` +
    `${pad(date.getDate())}` +
    `${pad(date.getHours())}` +
    `${pad(date.getMinutes())}` +
    `${pad(date.getSeconds())}Z`
  );
}

/**
 * Calculate comfortable PDF page size in points (72 pt = 1 inch) preserving exact slide aspect ratio.
 *
 * Uses UNIFORM 960 pt width for all landscape slides (both 16:9 -> 960x540 and 4:3 -> 960x720)
 * so every page fills the viewer width seamlessly without shrinking when chapters mix 16:9 & 4:3,
 * and strictly caps page width so no abnormally wide image can ever shrink the entire PDF's zoom.
 */
export function computePageSizePt(width, height) {
  const w = Math.max(1, Number(width) || 1280);
  const h = Math.max(1, Number(height) || 720);
  if (w >= h) {
    const pageW = 960;
    const pageH = Number(((pageW * h) / w).toFixed(2));
    return { pageW, pageH };
  }
  // Portrait slide: comfortable viewing width, capped height
  let pageW = 720;
  let pageH = (pageW * h) / w;
  if (pageH > 1080) {
    pageH = 1080;
    pageW = (pageH * w) / h;
  }
  return {
    pageW: Number(pageW.toFixed(2)),
    pageH: Number(pageH.toFixed(2)),
  };
}

/**
 * Build a PDF document as a Uint8Array from an array of JPEG slides.
 *
 * @param {Array<{jpegBytes: Uint8Array, width: number, height: number, colorComponents?: number}>} slides
 * @param {Object} [options]
 * @param {string} [options.title]
 * @param {Array<{title: string, pageIndex: number}>} [options.bookmarks]
 * @returns {Uint8Array}
 */
export function buildSlidesPdf(slides, options = {}) {
  if (!Array.isArray(slides) || slides.length === 0) {
    throw new Error('无法生成空课件 PDF（有效页数为 0）');
  }

  const title = options.title || '长江雨课堂课件';
  const rawBookmarks = Array.isArray(options.bookmarks) ? options.bookmarks : [];
  const validBookmarks = rawBookmarks.filter(
    (b) => b && typeof b.pageIndex === 'number' && b.pageIndex >= 0 && b.pageIndex < slides.length
  );

  // Reserve object numbers:
  // 1 = Catalog
  // 2 = Pages
  // For each slide i (0..N-1):
  //   imgObjId     = 3 + i * 3
  //   contentObjId = 4 + i * 3
  //   pageObjId    = 5 + i * 3
  // InfoObjId      = 3 + N * 3
  // If bookmarks exist:
  //   outlinesRootId = InfoObjId + 1
  //   bookmarkIds    = outlinesRootId + 1 .. outlinesRootId + K

  const n = slides.length;
  const infoObjId = 3 + n * 3;
  const hasOutlines = validBookmarks.length > 0;
  const outlinesRootId = hasOutlines ? infoObjId + 1 : 0;
  const totalObjects = hasOutlines ? outlinesRootId + validBookmarks.length : infoObjId;

  const chunks = [];
  let offset = 0;
  const objOffsets = new Array(totalObjects + 1).fill(0);

  function pushBytes(u8) {
    chunks.push(u8);
    offset += u8.length;
  }

  function pushAscii(str) {
    pushBytes(asciiBytes(str));
  }

  function beginObj(id) {
    objOffsets[id] = offset;
    pushAscii(`${id} 0 obj\n`);
  }

  function endObj() {
    pushAscii('\nendobj\n');
  }

  // Header + binary hint
  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  // Precompute page dimensions for OpenAction & bookmark /FitH destinations
  const pageSizes = slides.map((s) =>
    computePageSizePt(
      Math.max(1, Math.round(s.width || 1280)),
      Math.max(1, Math.round(s.height || 720))
    )
  );
  const firstPageH = pageSizes[0].pageH;

  // Object 1: Catalog
  // Use /PageMode /UseNone + /PageLayout /OneColumn + /OpenAction [5 0 R /FitH top]
  // so viewers open directly at full Fit-Width without a forced sidebar squeezing the slides
  // (bookmarks remain fully accessible via the viewer's outline panel).
  beginObj(1);
  if (hasOutlines) {
    pushAscii(
      `<< /Type /Catalog /Pages 2 0 R /Outlines ${outlinesRootId} 0 R ` +
        `/PageMode /UseNone /PageLayout /OneColumn /OpenAction [5 0 R /FitH ${firstPageH}] >>`
    );
  } else {
    pushAscii(
      `<< /Type /Catalog /Pages 2 0 R /PageMode /UseNone /PageLayout /OneColumn /OpenAction [5 0 R /FitH ${firstPageH}] >>`
    );
  }
  endObj();

  // Object 2: Pages
  const kidRefs = [];
  for (let i = 0; i < n; i++) {
    kidRefs.push(`${5 + i * 3} 0 R`);
  }
  beginObj(2);
  pushAscii(`<< /Type /Pages /Count ${n} /Kids [${kidRefs.join(' ')}] >>`);
  endObj();

  // Objects 3 .. (3 + 3N - 1): Slides
  for (let i = 0; i < n; i++) {
    const slide = slides[i];
    const imgObjId = 3 + i * 3;
    const contentObjId = 4 + i * 3;
    const pageObjId = 5 + i * 3;

    const imgBytes =
      slide.jpegBytes instanceof Uint8Array
        ? slide.jpegBytes
        : new Uint8Array(slide.jpegBytes);
    const imgW = Math.max(1, Math.round(slide.width || 1280));
    const imgH = Math.max(1, Math.round(slide.height || 720));
    const colorSpace = slide.colorComponents === 1 ? '/DeviceGray' : '/DeviceRGB';
    const { pageW, pageH } = pageSizes[i];

    // Image XObject
    beginObj(imgObjId);
    pushAscii(
      `<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} ` +
        `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${imgBytes.length} >>\nstream\n`
    );
    pushBytes(imgBytes);
    pushAscii('\nendstream');
    endObj();

    // Content stream drawing the slide image full-bleed
    const contentStr = `q\n${pageW} 0 0 ${pageH} 0 0 cm\n/Im0 Do\nQ\n`;
    const contentBytes = asciiBytes(contentStr);
    beginObj(contentObjId);
    pushAscii(`<< /Length ${contentBytes.length} >>\nstream\n`);
    pushBytes(contentBytes);
    pushAscii('endstream');
    endObj();

    // Page object
    beginObj(pageObjId);
    pushAscii(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] ` +
        `/Resources << /ProcSet [/PDF /ImageC /ImageB] /XObject << /Im0 ${imgObjId} 0 R >> >> ` +
        `/Contents ${contentObjId} 0 R >>`
    );
    endObj();
  }

  // Document Info object
  beginObj(infoObjId);
  pushAscii(
    `<< /Title ${encodePdfUtf16Hex(title)} ` +
      `/Creator ${encodePdfUtf16Hex('长江雨课堂课件助手')} ` +
      `/Producer ${encodePdfUtf16Hex('Changjiang Yuketang Courseware Helper')} ` +
      `/CreationDate (${formatPdfDate()}) >>`
  );
  endObj();

  // Outlines (Bookmarks)
  if (hasOutlines) {
    const firstId = outlinesRootId + 1;
    const lastId = outlinesRootId + validBookmarks.length;
    beginObj(outlinesRootId);
    pushAscii(
      `<< /Type /Outlines /First ${firstId} 0 R /Last ${lastId} 0 R /Count ${validBookmarks.length} >>`
    );
    endObj();

    for (let k = 0; k < validBookmarks.length; k++) {
      const bm = validBookmarks[k];
      const thisId = firstId + k;
      const targetPageObjId = 5 + bm.pageIndex * 3;
      const targetPageH = pageSizes[bm.pageIndex]?.pageH ?? firstPageH;
      const parts = [
        `/Title ${encodePdfUtf16Hex(bm.title || `第 ${k + 1} 份课件`)}`,
        `/Parent ${outlinesRootId} 0 R`,
        `/Dest [${targetPageObjId} 0 R /FitH ${targetPageH}]`,
      ];
      if (k > 0) parts.push(`/Prev ${thisId - 1} 0 R`);
      if (k < validBookmarks.length - 1) parts.push(`/Next ${thisId + 1} 0 R`);

      beginObj(thisId);
      pushAscii(`<< ${parts.join(' ')} >>`);
      endObj();
    }
  }

  // XRef table
  const xrefOffset = offset;
  pushAscii(`xref\n0 ${totalObjects + 1}\n`);
  pushAscii('0000000000 65535 f \n');
  for (let id = 1; id <= totalObjects; id++) {
    const offStr = String(objOffsets[id]).padStart(10, '0');
    pushAscii(`${offStr} 00000 n \n`);
  }

  // Trailer
  pushAscii(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info ${infoObjId} 0 R >>\n` +
      `startxref\n${xrefOffset}\n%%EOF\n`
  );

  // Concatenate into single Uint8Array
  const out = new Uint8Array(offset);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}
