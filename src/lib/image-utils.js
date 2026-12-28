/**
 * Browser-side slide image fetcher, HD candidate prober, JPEG normalizer,
 * and ink-preserving perceptual fingerprint extractor (v1.3.0).
 *
 * Key upgrades:
 *  - High-precision 64x36 mean grayscale grid + 64x36 ink-contrast grid (computed from 256x144)
 *    so thin math formulas and small subtitle lines never average away into false-positive duplicates
 *  - Automatic second-pass low-concurrency retry recovery for transiently failed slides + explicit failed list
 *  - Progressive mipmap-style downscaling & aspect-ratio guarded HD candidate probing
 */

import {
  GRID_H,
  GRID_W,
  analyzeGrayscaleGrid,
  computeDHashFrom9x8,
  computeInkGridFromHiRes,
} from './dedup-engine.js';
import { canonicalImageUrl, runWithConcurrency, sleep } from './utils.js';

export const LOW_RES_MOSAIC_MAX_WIDTH = 400;
export const HD_PROBE_THRESHOLD_WIDTH = 600;
const HIRES_SCALE = 4; // 64*4 = 256, 36*4 = 144

/**
 * Fast 64-bit hex FNV-1a hash of a Uint8Array (for instant exact-duplicate matching).
 */
export function hashBytesFast(bytes) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    '_' +
    bytes.length.toString(16)
  );
}

/**
 * Check if Uint8Array starts with JPEG SOI marker (FF D8) and parse width/height from SOF marker.
 */
export function parseJpegInfo(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;

    const marker = bytes[offset++];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) break;

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 8 <= bytes.length) {
        const precision = bytes[offset + 2];
        const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
        const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const components = bytes[offset + 7];
        return {
          width,
          height,
          precision,
          components,
          isProgressive: marker === 0xc2,
          pdfDirectSafe: precision === 8 && (components === 1 || components === 3),
        };
      }
    }
    offset += segLen;
  }
  return null;
}

/**
 * Quick width/height probe for PNG header (IHDR) in addition to JPEG SOF.
 */
export function probeImageDimensions(bytes) {
  const j = parseJpegInfo(bytes);
  if (j) return { width: j.width, height: j.height };
  if (
    bytes &&
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: dv.getUint32(16, false), height: dv.getUint32(20, false) };
  }
  return null;
}

/**
 * If a URL contains unsigned CDN image resize / thumbnail parameters (Aliyun OSS, Qiniu, COS),
 * return a cleaned URL candidate that may serve the original full-resolution image.
 */
export function buildUnsignedHdUrlVariant(url) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return null;
  try {
    const u = new URL(url);
    const qsLower = u.search.toLowerCase();
    const isSigned =
      qsLower.includes('signature=') ||
      qsLower.includes('ossaccesskeyid=') ||
      qsLower.includes('q-signature=') ||
      qsLower.includes('token=') ||
      qsLower.includes('sign=');

    if (!isSigned && u.search) {
      const hasResize =
        qsLower.includes('x-oss-process') ||
        qsLower.includes('imageview') ||
        qsLower.includes('imagemogr') ||
        qsLower.includes('image_process');
      if (hasResize) {
        return `${u.origin}${u.pathname}`;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Fetch image bytes from a slide URL with exponential backoff retries and smart credential handling.
 */
async function fetchImageBytes(url, retries = 4) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const isYkt = /^https?:\/\/[^/]*yuketang\.cn\//i.test(url);
      let resp = await fetch(url, {
        method: 'GET',
        credentials: isYkt ? 'include' : 'omit',
      });
      if (!resp.ok && !isYkt && (resp.status === 401 || resp.status === 403)) {
        resp = await fetch(url, { method: 'GET', credentials: 'include' });
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.length < 100) {
        throw new Error('图片数据过小或无效');
      }
      return bytes;
    } catch (err) {
      lastError = err;
      if (attempt < retries - 1) {
        const backoff = Math.round(400 * Math.pow(1.9, attempt) + Math.random() * 200);
        await sleep(backoff);
      }
    }
  }
  throw lastError || new Error('图片下载失败');
}

/**
 * Fetch the highest-resolution available image bytes for a slide descriptor.
 */
async function fetchBestSlideBytes(slide) {
  if (slide.localBytes instanceof Uint8Array) {
    return { bytes: slide.localBytes, usedUrl: slide.url };
  }

  let bestBytes = await fetchImageBytes(slide.url);
  let bestUrl = slide.url;
  let bestDims = probeImageDimensions(bestBytes);
  let bestArea = bestDims ? bestDims.width * bestDims.height : 0;

  if (bestDims && bestDims.width < HD_PROBE_THRESHOLD_WIDTH) {
    const extras = [];
    const seen = new Set([slide.url]);

    const cleaned = buildUnsignedHdUrlVariant(slide.url);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      extras.push(cleaned);
    }

    if (Array.isArray(slide.candidateUrls)) {
      for (const candUrl of slide.candidateUrls) {
        if (candUrl && !seen.has(candUrl)) {
          seen.add(candUrl);
          extras.push(candUrl);
          const candCleaned = buildUnsignedHdUrlVariant(candUrl);
          if (candCleaned && !seen.has(candCleaned)) {
            seen.add(candCleaned);
            extras.push(candCleaned);
          }
        }
      }
    }

    for (const altUrl of extras) {
      try {
        const altBytes = await fetchImageBytes(altUrl, 1);
        const altDims = probeImageDimensions(altBytes);
        if (!altDims || altDims.width <= 0 || altDims.height <= 0) continue;

        const altAr = altDims.width / altDims.height;
        const baseAr = bestDims && bestDims.height > 0 ? bestDims.width / bestDims.height : 0;
        if (altAr > 2.4 || altAr < 0.4) continue;
        if (baseAr > 0 && Math.abs(altAr - baseAr) / Math.max(altAr, baseAr) > 0.2) continue;

        const altArea = altDims.width * altDims.height;
        if (altArea > bestArea) {
          bestBytes = altBytes;
          bestUrl = altUrl;
          bestDims = altDims;
          bestArea = altArea;
          if (altDims.width >= 960) break;
        }
      } catch {
        // Alternate probe failed; ignore gracefully
      }
    }
  }

  return { bytes: bestBytes, usedUrl: bestUrl };
}

/**
 * Progressive multi-step canvas downscaling to avoid single-step bilinear aliasing.
 */
function downscaleProgressive(bitmap, targetW, targetH) {
  let curSrc = bitmap;
  let curW = bitmap.width;
  let curH = bitmap.height;

  while (curW > targetW * 2 && curH > targetH * 2) {
    const nextW = Math.max(targetW, Math.round(curW / 2));
    const nextH = Math.max(targetH, Math.round(curH / 2));
    const stepCanvas = document.createElement('canvas');
    stepCanvas.width = nextW;
    stepCanvas.height = nextH;
    const ctx = stepCanvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (curSrc === bitmap) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, nextW, nextH);
    }
    ctx.drawImage(curSrc, 0, 0, nextW, nextH);
    curSrc = stepCanvas;
    curW = nextW;
    curH = nextH;
  }

  const outCanvas = document.createElement('canvas');
  outCanvas.width = targetW;
  outCanvas.height = targetH;
  const oCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  oCtx.imageSmoothingEnabled = true;
  oCtx.imageSmoothingQuality = 'high';
  oCtx.fillStyle = '#ffffff';
  oCtx.fillRect(0, 0, targetW, targetH);
  oCtx.drawImage(curSrc, 0, 0, targetW, targetH);
  return outCanvas;
}

/**
 * Decode an image Blob into a reusable canvas pipeline to compute:
 * - High-precision 64x36 mean grayscale grid + 64x36 ink-contrast grid (from 256x144)
 * - 9x8 dHash + bg/fg/blank stats + 4x4 block means
 * - thumbnail DataURL (for visual dedup preview)
 * - PDF-ready JPEG Uint8Array
 */
export async function processImageBytes(rawBytes, options = {}) {
  const qualityMode = options.qualityMode || 'original';
  const compactQuality = Number(options.compactQuality ?? 0.84);
  const jpegInfo = parseJpegInfo(rawBytes);
  const mime = jpegInfo ? 'image/jpeg' : 'image/png';
  const blob = new Blob([rawBytes], { type: mime });

  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width;
  const height = bitmap.height;

  try {
    // 1. Progressive downscale to 256x144 so thin formulas & text stay sharp for ink extraction
    const hiW = GRID_W * HIRES_SCALE;
    const hiH = GRID_H * HIRES_SCALE;
    const hiCanvas = downscaleProgressive(bitmap, hiW, hiH);
    const hiRgba = hiCanvas
      .getContext('2d', { willReadFrequently: true })
      .getImageData(0, 0, hiW, hiH).data;

    const hiGray = new Uint8Array(hiW * hiH);
    for (let i = 0, p = 0; i < hiGray.length; i++, p += 4) {
      hiGray[i] = Math.round(0.299 * hiRgba[p] + 0.587 * hiRgba[p + 1] + 0.114 * hiRgba[p + 2]);
    }

    // Pool 256x144 -> 64x36 mean grayscale grid (exact 4x4 box average)
    const grid = new Uint8Array(GRID_W * GRID_H);
    for (let gy = 0; gy < GRID_H; gy++) {
      for (let gx = 0; gx < GRID_W; gx++) {
        let sum = 0;
        const y0 = gy * HIRES_SCALE;
        const x0 = gx * HIRES_SCALE;
        for (let dy = 0; dy < HIRES_SCALE; dy++) {
          const row = (y0 + dy) * hiW + x0;
          for (let dx = 0; dx < HIRES_SCALE; dx++) {
            sum += hiGray[row + dx];
          }
        }
        grid[gy * GRID_W + gx] = Math.round(sum / (HIRES_SCALE * HIRES_SCALE));
      }
    }

    const stats = analyzeGrayscaleGrid(grid);
    const inkGrid = computeInkGridFromHiRes(hiGray, hiW, hiH, stats.bgColor);

    // Refine blank detection using inkGrid too (prevents sparse-formula slide from ever looking blank!)
    let inkCells = 0;
    for (let i = 0; i < inkGrid.length; i++) {
      if (inkGrid[i] > 28) inkCells += 1;
    }
    const isBlank = stats.isBlank && inkCells <= 6;

    // 2. 9x8 grayscale grid for 64-bit dHash
    const hashCanvas = document.createElement('canvas');
    hashCanvas.width = 9;
    hashCanvas.height = 8;
    const hCtx = hashCanvas.getContext('2d', { willReadFrequently: true });
    hCtx.imageSmoothingEnabled = true;
    hCtx.imageSmoothingQuality = 'high';
    hCtx.drawImage(hiCanvas, 0, 0, 9, 8);
    const rgba9 = hCtx.getImageData(0, 0, 9, 8).data;

    const gray9x8 = new Uint8Array(72);
    for (let i = 0, p = 0; i < 72; i++, p += 4) {
      gray9x8[i] = Math.round(0.299 * rgba9[p] + 0.587 * rgba9[p + 1] + 0.114 * rgba9[p + 2]);
    }
    const { dHashHi, dHashLo } = computeDHashFrom9x8(gray9x8);

    // 3. Thumbnail preview (~200px wide)
    const thumbW = Math.min(200, Math.max(128, width));
    const thumbH = Math.max(1, Math.round((height / width) * thumbW));
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = thumbW;
    thumbCanvas.height = thumbH;
    const tCtx = thumbCanvas.getContext('2d');
    tCtx.fillStyle = '#ffffff';
    tCtx.fillRect(0, 0, thumbW, thumbH);
    tCtx.drawImage(bitmap, 0, 0, thumbW, thumbH);
    const thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.68);

    // 4. PDF-ready JPEG bytes
    let jpegBytes = rawBytes;
    let colorComponents = jpegInfo?.components || 3;
    const needReencode = !jpegInfo || !jpegInfo.pdfDirectSafe || qualityMode === 'compact';

    if (needReencode) {
      const outCanvas = document.createElement('canvas');
      outCanvas.width = width;
      outCanvas.height = height;
      const oCtx = outCanvas.getContext('2d');
      oCtx.fillStyle = '#ffffff';
      oCtx.fillRect(0, 0, width, height);
      oCtx.drawImage(bitmap, 0, 0, width, height);
      const q = qualityMode === 'compact' ? compactQuality : 0.93;
      const outBlob = await new Promise((resolve) => outCanvas.toBlob(resolve, 'image/jpeg', q));
      jpegBytes = new Uint8Array(await outBlob.arrayBuffer());
      colorComponents = 3;
    }

    return {
      width,
      height,
      isLowResMosaic: width < LOW_RES_MOSAIC_MAX_WIDTH || height < 220,
      jpegBytes,
      colorComponents,
      byteHash: hashBytesFast(rawBytes),
      thumbDataUrl,
      fingerprint: {
        width,
        height,
        grid,
        inkGrid,
        dHashHi,
        dHashLo,
        bgColor: stats.bgColor,
        fgCount: stats.fgCount,
        inkCells,
        isBlank,
        blockMeans: stats.blockMeans,
      },
    };
  } finally {
    bitmap.close?.();
  }
}

/**
 * Download & analyze all slides across selected decks with bounded concurrency
 * plus an automatic low-concurrency recovery pass for any transiently failed slides.
 */
export async function fetchAndAnalyzeDecks(selectedDecks, cacheMap, options = {}, onProgress) {
  const qualityMode = options.qualityMode || 'original';
  const concurrency = options.concurrency || 6;

  const tasks = [];
  for (const deck of selectedDecks) {
    const slides = deck.slides || [];
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i];
      const uid = `${deck.id}::${i}`;
      tasks.push({
        uid,
        deckId: deck.id,
        deckTitle: deck.title,
        pageNumber: i + 1,
        slide: s,
      });
    }
  }

  let completed = 0;
  const processedByUid = new Map();
  let failedTasks = [];

  async function processOneTask(task) {
    const cacheKey = `${task.slide.url}::${qualityMode}::v13`;
    let cachedEntry = cacheMap.get(cacheKey);
    if (!cachedEntry) {
      const { bytes, usedUrl } = await fetchBestSlideBytes(task.slide);
      const media = await processImageBytes(bytes, { qualityMode });
      cachedEntry = { media, usedUrl };
      cacheMap.set(cacheKey, cachedEntry);
    }

    const { media, usedUrl } = cachedEntry;
    processedByUid.set(task.uid, {
      uid: task.uid,
      deckId: task.deckId,
      deckTitle: task.deckTitle,
      pageNumber: task.pageNumber,
      apiPageIndex: task.slide.pageIndex ?? task.pageNumber,
      url: usedUrl || task.slide.url,
      urlField: task.slide.urlField || '',
      isThumbnailFallback: Boolean(task.slide.isThumbnailFallback),
      debugFields: task.slide.debugFields,
      canonicalUrl: canonicalImageUrl(usedUrl || task.slide.url),
      byteHash: media.byteHash,
      width: media.width,
      height: media.height,
      isLowResMosaic: media.isLowResMosaic,
      jpegBytes: media.jpegBytes,
      colorComponents: media.colorComponents,
      thumbDataUrl: media.thumbDataUrl,
      fingerprint: media.fingerprint,
    });
  }

  // Pass 1: Concurrent download
  await runWithConcurrency(tasks, concurrency, async (task) => {
    try {
      await processOneTask(task);
    } catch (err) {
      failedTasks.push({ task, error: err?.message || '加载失败' });
    } finally {
      completed += 1;
      onProgress?.({
        completed,
        total: tasks.length,
        failed: failedTasks.length,
        currentDeck: task.deckTitle,
      });
    }
  });

  // Pass 2: Automatic gentle retry recovery (concurrency=2) so CDN hiccups don't cause missing pages!
  if (failedTasks.length > 0) {
    const toRetry = failedTasks;
    failedTasks = [];
    let retried = 0;
    await sleep(600);
    await runWithConcurrency(toRetry, 2, async ({ task }) => {
      try {
        await processOneTask(task);
      } catch (err) {
        failedTasks.push({ task, error: err?.message || '加载失败' });
        console.warn(`[YKT Helper] Slide permanently failed ${task.uid}:`, err);
      } finally {
        retried += 1;
        onProgress?.({
          completed: tasks.length - toRetry.length + retried,
          total: tasks.length,
          failed: failedTasks.length,
          currentDeck: `重试失败页 (${retried}/${toRetry.length})：${task.deckTitle}`,
        });
      }
    });
  }

  // Reconstruct ordered decks preserving exact slide sequence
  const analyzedDecks = selectedDecks.map((deck) => {
    const slides = [];
    let minWidth = Infinity;
    let maxWidth = 0;
    let lowResCount = 0;

    for (let i = 0; i < (deck.slides || []).length; i++) {
      const uid = `${deck.id}::${i}`;
      const item = processedByUid.get(uid);
      if (item) {
        slides.push(item);
        if (item.width < minWidth) minWidth = item.width;
        if (item.width > maxWidth) maxWidth = item.width;
        if (item.isLowResMosaic) lowResCount += 1;
      }
    }

    return {
      ...deck,
      slides,
      resolutionMeta: {
        minWidth: Number.isFinite(minWidth) ? minWidth : 0,
        maxWidth,
        lowResCount,
        hasMosaic: lowResCount > 0,
        sampleLowResSlide: slides.find((s) => s.isLowResMosaic) || null,
      },
    };
  });

  const failedSlides = failedTasks.map(({ task, error }) => ({
    uid: task.uid,
    deckId: task.deckId,
    deckTitle: task.deckTitle,
    pageNumber: task.pageNumber,
    url: task.slide.url,
    error,
  }));

  return { analyzedDecks, totalTasks: tasks.length, failed: failedSlides.length, failedSlides };
}
