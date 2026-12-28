/**
 * Smart multi-layer slide deduplication & sequence-aligned merging engine (v1.3.0).
 *
 * Pure JS (zero DOM dependencies) — executes in milliseconds in the browser and is fully
 * unit-testable in Node.js.
 *
 * Key architecture:
 *  1. High-precision 64x36 mean grayscale grid + 64x36 ink-contrast grid (from 256x144)
 *     + 8x6 localized patch guard: eliminates false-positive deletion of different formula/cover slides
 *     that share the same PowerPoint template sidebar or background photo.
 *  2. Cross-resolution interior-cosine matching + HD-Always-Wins retention policy.
 *  3. Sequence-Aligned In-Place Revision & Continuation Merging (LCS/LIS anchor alignment):
 *     When a later lesson uploads a revised or continued version of the same PPT, updated/inserted
 *     slides are placed IN-PLACE at their exact surrounding anchor position instead of being dumped
 *     at the end of the chapter.
 *  4. Dual output plans:
 *     - Merged PDF (sequence-aligned, deduplicated, clean chapter bookmarks)
 *     - Separate PDFs (configurable: intra-deck dedup | sync with merged | raw original)
 */

export const GRID_W = 64;
export const GRID_H = 36;
export const GRID_LEN = GRID_W * GRID_H;
export const DEFAULT_LOW_RES_MIN_WIDTH = 400;

function popcount32(x) {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function dHashHamming(a, b) {
  return popcount32((a.dHashHi ^ b.dHashHi) >>> 0) + popcount32((a.dHashLo ^ b.dHashLo) >>> 0);
}

/**
 * Compute 64-bit dHash from a 9x8 grayscale array (72 bytes).
 */
export function computeDHashFrom9x8(gray9x8) {
  let hi = 0;
  let lo = 0;
  let bit = 0;
  for (let y = 0; y < 8; y++) {
    const row = y * 9;
    for (let x = 0; x < 8; x++) {
      const one = gray9x8[row + x] > gray9x8[row + x + 1] ? 1 : 0;
      if (bit < 32) {
        hi = ((hi << 1) | one) >>> 0;
      } else {
        lo = ((lo << 1) | one) >>> 0;
      }
      bit += 1;
    }
  }
  return { dHashHi: hi, dHashLo: lo };
}

/**
 * Compute 64x36 ink-preserving contrast grid from a higher-resolution grayscale buffer (e.g. 256x144).
 * Each cell records the maximum contrast deviation from the slide's dominant background within that block,
 * preserving thin math formulas and small text strokes that mean-pooling would erase.
 */
export function computeInkGridFromHiRes(hiGray, hiW, hiH, bgColor) {
  const ink = new Uint8Array(GRID_LEN);
  const scaleX = Math.max(1, Math.round(hiW / GRID_W));
  const scaleY = Math.max(1, Math.round(hiH / GRID_H));

  for (let gy = 0; gy < GRID_H; gy++) {
    const y0 = Math.min(hiH - 1, gy * scaleY);
    const y1 = Math.min(hiH, y0 + scaleY);
    for (let gx = 0; gx < GRID_W; gx++) {
      const x0 = Math.min(hiW - 1, gx * scaleX);
      const x1 = Math.min(hiW, x0 + scaleX);
      let maxDev = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * hiW;
        for (let x = x0; x < x1; x++) {
          const dev = Math.abs(hiGray[row + x] - bgColor);
          if (dev > maxDev) maxDev = dev;
        }
      }
      ink[gy * GRID_W + gx] = maxDev;
    }
  }
  return ink;
}

/**
 * Derive a fallback inkGrid directly from a 64x36 mean grid when no hi-res inkGrid was supplied.
 */
function ensureInkGrid(fp) {
  if (fp.inkGrid && fp.inkGrid.length === fp.grid.length) return fp.inkGrid;
  const g = fp.grid;
  const bg = fp.bgColor;
  const derived = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i++) {
    derived[i] = Math.abs(g[i] - bg);
  }
  fp.inkGrid = derived;
  return derived;
}

/**
 * Build statistical fingerprint metadata (bgColor, fgCount, isBlank, 4x4 blockMeans) from a 64x36 grayscale grid.
 */
export function analyzeGrayscaleGrid(grid) {
  const len = grid.length;
  const bins = new Uint32Array(32);
  for (let i = 0; i < len; i++) {
    bins[grid[i] >>> 3] += 1;
  }
  let bestBin = 31;
  let bestCount = -1;
  for (let b = 0; b < 32; b++) {
    if (bins[b] > bestCount) {
      bestCount = bins[b];
      bestBin = b;
    }
  }
  let bgSum = 0;
  let bgCnt = 0;
  const lo = bestBin * 8;
  const hi = lo + 7;
  for (let i = 0; i < len; i++) {
    const v = grid[i];
    if (v >= lo && v <= hi) {
      bgSum += v;
      bgCnt += 1;
    }
  }
  const bgColor = bgCnt > 0 ? Math.round(bgSum / bgCnt) : 255;

  let fgCount = 0;
  for (let i = 0; i < len; i++) {
    if (Math.abs(grid[i] - bgColor) > 16) {
      fgCount += 1;
    }
  }

  // 4x4 coarse block means (each block is 16x9 = 144 pixels on 64x36) for mathematically exact
  // triangle-inequality early rejection
  const blockMeans = new Float32Array(16);
  const bw = GRID_W / 4; // 16
  const bh = GRID_H / 4; // 9
  const bPixels = bw * bh; // 144
  if (len === GRID_LEN) {
    for (let by = 0; by < 4; by++) {
      for (let bx = 0; bx < 4; bx++) {
        let sum = 0;
        const y0 = by * bh;
        const x0 = bx * bw;
        for (let dy = 0; dy < bh; dy++) {
          const row = (y0 + dy) * GRID_W + x0;
          for (let dx = 0; dx < bw; dx++) {
            sum += grid[row + dx];
          }
        }
        blockMeans[by * 4 + bx] = sum / bPixels;
      }
    }
  }

  return {
    bgColor,
    fgCount,
    isBlank: fgCount <= 6,
    blockMeans,
  };
}

/**
 * Bottom-right page number corner mask on 64x36 grid (rightmost 12.5% x bottom 14%).
 */
function isCornerMaskXY(x, y) {
  return x >= 56 && y >= 31;
}

function isCornerMaskPixel(k) {
  const x = k % GRID_W;
  const y = (k / GRID_W) | 0;
  return isCornerMaskXY(x, y);
}

/**
 * Detect whether two slides have a major resolution disparity (e.g. 1280x720 HD vs 512x288 / 128x72 low-res).
 */
function isCrossResolutionPair(fpA, fpB) {
  const wA = Number(fpA?.width || 0);
  const wB = Number(fpB?.width || 0);
  if (wA <= 0 || wB <= 0) return false;
  const maxW = Math.max(wA, wB);
  const minW = Math.min(wA, wB);
  return maxW >= minW * 1.8 && minW < 700;
}

/**
 * Cross-resolution similarity over 16x12 (4x3 box-averaged from 64x36) grids using BOTH full-frame L1
 * and interior-content cosine correlation.
 */
function computeCrossResSimilarity(fpA, fpB, ignoreCorner) {
  const gA = fpA.grid;
  const gB = fpB.grid;
  const bgA = fpA.bgColor;
  const bgB = fpB.bgColor;

  let total = 0;
  let l1DiffSum = 0;
  let fullDot = 0;
  let fullNormA = 0;
  let fullNormB = 0;

  let innerDot = 0;
  let innerNormA = 0;
  let innerNormB = 0;
  let innerDiffSum = 0;
  let innerCount = 0;

  // 16x12 cells from 64x36 -> each cell is 4x3 = 12 pixels
  for (let by = 0; by < 12; by++) {
    for (let bx = 0; bx < 16; bx++) {
      if (ignoreCorner && bx >= 14 && by >= 10) continue;

      let sA = 0;
      let sB = 0;
      const y0 = by * 3;
      const x0 = bx * 4;
      for (let dy = 0; dy < 3; dy++) {
        const row = (y0 + dy) * GRID_W + x0;
        for (let dx = 0; dx < 4; dx++) {
          sA += gA[row + dx];
          sB += gB[row + dx];
        }
      }
      const mA = sA / 12;
      const mB = sB / 12;

      total += 1;
      const diff = Math.abs(mA - mB);
      l1DiffSum += diff;

      const dA = mA - bgA;
      const dB = mB - bgB;
      fullDot += dA * dB;
      fullNormA += dA * dA;
      fullNormB += dB * dB;

      if (by >= 2 && by <= 9 && bx >= 1 && bx <= 14) {
        innerCount += 1;
        innerDiffSum += diff;
        innerDot += dA * dB;
        innerNormA += dA * dA;
        innerNormB += dB * dB;
      }
    }
  }

  if (total === 0) return 0;
  const l1Sim = 1 - l1DiffSum / (total * 255);
  const innerL1 = innerCount > 0 ? 1 - innerDiffSum / (innerCount * 255) : l1Sim;

  if (fullNormA < 100 && fullNormB < 100) {
    return l1Sim;
  }

  const fullCos = fullNormA > 0 && fullNormB > 0 ? Math.max(0, fullDot / Math.sqrt(fullNormA * fullNormB)) : 0;
  const innerCos =
    innerNormA > 200 && innerNormB > 200
      ? Math.max(0, innerDot / Math.sqrt(innerNormA * innerNormB))
      : fullCos;

  return Math.max(0, Math.min(1, Math.min(l1Sim, innerL1, 0.5 * fullCos + 0.5 * innerCos)));
}

/**
 * Compute ink-aware, localized-patch-guarded visual similarity in [0, 1] between two slide fingerprints.
 */
export function computeVisualSimilarity(fpA, fpB, options = {}) {
  if (!fpA?.grid || !fpB?.grid || fpA.grid.length !== GRID_LEN || fpB.grid.length !== GRID_LEN) {
    return 0;
  }
  const ignoreCorner = options.ignoreCornerPageNumber !== false;
  const minThreshold = Number(options.minThreshold || 0);
  const crossRes = isCrossResolutionPair(fpA, fpB);

  // Aspect ratio guard (reject 4:3 vs 16:9 mismatches)
  if (fpA.width > 0 && fpA.height > 0 && fpB.width > 0 && fpB.height > 0) {
    const arA = fpA.width / fpA.height;
    const arB = fpB.width / fpB.height;
    if (Math.abs(arA - arB) / Math.max(arA, arB) > 0.08) {
      return 0;
    }
  }

  // Exact triangle-inequality coarse prefilter on 4x4 blocks (144 pixels/block)
  if (!crossRes && minThreshold > 0 && fpA.blockMeans && fpB.blockMeans) {
    const bmA = fpA.blockMeans;
    const bmB = fpB.blockMeans;
    let blockDiffSum = 0;
    const blockCount = ignoreCorner ? 15 : 16;
    for (let b = 0; b < blockCount; b++) {
      blockDiffSum += Math.abs(bmA[b] - bmB[b]);
    }
    const totalUnmasked = ignoreCorner ? GRID_LEN - 40 : GRID_LEN; // 8*5 = 40 masked corner cells
    const upperBoundSimL1 = 1 - (blockDiffSum * 144) / (totalUnmasked * 255);
    if (upperBoundSimL1 + 1e-6 < minThreshold) {
      return 0;
    }
  }

  const gA = fpA.grid;
  const gB = fpB.grid;
  const inkA = ensureInkGrid(fpA);
  const inkB = ensureInkGrid(fpB);
  const bgA = fpA.bgColor;
  const bgB = fpB.bgColor;

  let totalPixels = 0;
  let totalDiff = 0;
  let unionCount = 0;
  let unionGridDiffSum = 0;
  let unionInkDiffSum = 0;
  let unionMatchCount = 0;

  // Also track 8x6 = 48 localized patches (each patch is 8x6 = 48 cells on 64x36)
  // to catch slides that share 95% template/photo but differ sharply in one title or formula region!
  const patchInkDiff = new Float32Array(48);
  const patchChanged = new Uint16Array(48);
  const patchCells = new Uint16Array(48);

  for (let y = 0; y < GRID_H; y++) {
    const py = (y / 6) | 0; // 0..5
    const rowOff = y * GRID_W;
    for (let x = 0; x < GRID_W; x++) {
      if (ignoreCorner && isCornerMaskXY(x, y)) continue;

      const k = rowOff + x;
      totalPixels += 1;

      const a = gA[k];
      const b = gB[k];
      const gDiff = Math.abs(a - b);
      totalDiff += gDiff;

      const ia = inkA[k];
      const ib = inkB[k];
      const iDiff = Math.abs(ia - ib);

      const pIdx = py * 8 + (x >>> 3); // 0..47
      patchCells[pIdx] += 1;
      patchInkDiff[pIdx] += iDiff;
      if (iDiff > 32 || gDiff > 24) {
        patchChanged[pIdx] += 1;
      }

      const isContentA = ia > 28 || Math.abs(a - bgA) > 16;
      const isContentB = ib > 28 || Math.abs(b - bgB) > 16;
      if (isContentA || isContentB) {
        unionCount += 1;
        unionGridDiffSum += gDiff;
        unionInkDiffSum += iDiff;
        if (gDiff <= 22 && iDiff <= 30) {
          unionMatchCount += 1;
        }
      }
    }
  }

  const simL1 = totalPixels > 0 ? 1 - totalDiff / (totalPixels * 255) : 0;

  // Evaluate worst localized patch difference (skip bottom-right corner patch #47 when ignoreCorner=true,
  // and tolerate tiny 1-line date footer in bottom-left corner patch #40 ONLY at very low changed ratio)
  let worstPatchMeanInk = 0;
  let worstPatchChangedRatio = 0;
  for (let p = 0; p < 48; p++) {
    if (ignoreCorner && p === 47) continue;
    const cnt = patchCells[p];
    if (cnt < 12) continue;
    const meanInk = patchInkDiff[p] / cnt;
    const chRatio = patchChanged[p] / cnt;
    if (meanInk > worstPatchMeanInk) worstPatchMeanInk = meanInk;
    if (chRatio > worstPatchChangedRatio) worstPatchChangedRatio = chRatio;
  }

  // Smooth localized-change penalty:
  // Identical/recompressed slides have worstPatchMeanInk <= 12 and worstPatchChangedRatio <= 0.10 -> penalty = 0 (score = 1.0).
  // Different formula / subtitle slides spike to worstPatchMeanInk >= 28..70 or worstPatchChangedRatio >= 0.25..0.60!
  const patchInkScore = Math.max(0, Math.min(1, 1 - Math.max(0, worstPatchMeanInk - 14) / 95));
  const patchChangeScore = Math.max(0, Math.min(1, 1 - Math.max(0, worstPatchChangedRatio - 0.14) * 0.85));
  const patchGuardScore = Math.min(patchInkScore, patchChangeScore);

  let regularScore;
  if (unionCount < 16) {
    const bgSim = 1 - Math.abs(bgA - bgB) / 255;
    regularScore = Math.max(0, Math.min(1, Math.min(simL1, bgSim, patchGuardScore)));
  } else {
    const fgGridSim = 1 - unionGridDiffSum / (unionCount * 255);
    const fgInkSim = 1 - unionInkDiffSum / (unionCount * 255);
    const fgMatchRatio = unionMatchCount / unionCount;
    const fgCombined = 0.30 * fgGridSim + 0.30 * fgInkSim + 0.40 * fgMatchRatio;
    regularScore = Math.max(0, Math.min(1, Math.min(simL1, fgCombined, patchGuardScore)));
  }

  if (crossRes) {
    const crossScore = computeCrossResSimilarity(fpA, fpB, ignoreCorner);
    return Math.max(regularScore, crossScore);
  }
  return regularScore;
}

/**
 * Detect whether `fpPrev` is an earlier PPT animation build step of `fpNext`.
 */
export function isAnimationPrecursor(fpPrev, fpNext, options = {}) {
  if (!fpPrev?.grid || !fpNext?.grid || fpPrev.grid.length !== GRID_LEN || fpNext.grid.length !== GRID_LEN) {
    return false;
  }
  const ignoreCorner = options.ignoreCornerPageNumber !== false;

  if (fpPrev.width > 0 && fpPrev.height > 0 && fpNext.width > 0 && fpNext.height > 0) {
    const arA = fpPrev.width / fpPrev.height;
    const arB = fpNext.width / fpNext.height;
    if (Math.abs(arA - arB) / Math.max(arA, arB) > 0.04) return false;
  }

  if (Math.abs(fpPrev.bgColor - fpNext.bgColor) > 12) return false;
  if (fpPrev.fgCount < 12) return false;

  const gA = fpPrev.grid;
  const gB = fpNext.grid;
  const inkA = ensureInkGrid(fpPrev);
  const inkB = ensureInkGrid(fpNext);
  const bgA = fpPrev.bgColor;
  const bgB = fpNext.bgColor;

  let fgPrev = 0;
  let preserved = 0;
  let addedFg = 0;
  let changedTotal = 0;

  for (let k = 0; k < GRID_LEN; k++) {
    if (ignoreCorner && isCornerMaskPixel(k)) continue;
    const a = gA[k];
    const b = gB[k];
    const diff = Math.abs(a - b);
    const iDiff = Math.abs(inkA[k] - inkB[k]);

    const aIsFg = inkA[k] > 28 || Math.abs(a - bgA) > 18;
    const bIsFg = inkB[k] > 32 || Math.abs(b - bgB) > 22;

    if (aIsFg) {
      fgPrev += 1;
      if (diff <= 18 && iDiff <= 28) {
        preserved += 1;
      }
    } else if (bIsFg && (diff > 18 || iDiff > 28)) {
      addedFg += 1;
    }

    if (diff > 18 || iDiff > 28) {
      changedTotal += 1;
    }
  }

  if (fgPrev < 12) return false;
  const preservedRatio = preserved / fgPrev;
  const addedRatio = addedFg / fgPrev;
  const pureAdditionRatio = changedTotal > 0 ? addedFg / changedTotal : 0;

  return (
    preservedRatio >= 0.92 &&
    addedFg >= 24 &&
    addedRatio >= 0.04 &&
    pureAdditionRatio >= 0.80
  );
}

function isExactDuplicate(slideA, slideB) {
  if (slideA.byteHash && slideB.byteHash && slideA.byteHash === slideB.byteHash) {
    return true;
  }
  if (slideA.canonicalUrl && slideB.canonicalUrl && slideA.canonicalUrl === slideB.canonicalUrl) {
    return true;
  }
  return false;
}

function slidePixelArea(slide) {
  const w = Number(slide?.width || slide?.fingerprint?.width || 0);
  const h = Number(slide?.height || slide?.fingerprint?.height || 0);
  return w * h;
}

function isLowResSlide(slide, minWidth) {
  const w = Number(slide?.width || slide?.fingerprint?.width || 0);
  return w > 0 && w < minWidth;
}

/**
 * Exact O(P log P) Longest Strictly-Increasing Anchor Subsequence (LCS alignment)
 * between incoming deck slides `dSlides` and an existing logical chapter group `gSlides`.
 * Guarantees strictly monotonic order-preserving anchor pairs: d0 < d1 < ... AND g0 < g1 < ...
 */
function findMonotonicAnchors(dSlides, gSlides, matchFn) {
  // Collect matching pairs sorted by (dIdx ASC, gIdx DESC) so patience-sorting LIS on gIdx
  // selects each dIdx at most once and finds the exact maximum monotonic alignment!
  const pairs = [];
  for (let dIdx = 0; dIdx < dSlides.length; dIdx++) {
    const matchedGs = [];
    for (let gIdx = 0; gIdx < gSlides.length; gIdx++) {
      const m = matchFn(dSlides[dIdx], gSlides[gIdx]);
      if (m.matched) {
        matchedGs.push({ dIdx, gIdx, isExact: m.isExact, similarity: m.similarity });
      }
    }
    // Descending gIdx for this dIdx
    for (let k = matchedGs.length - 1; k >= 0; k--) {
      pairs.push(matchedGs[k]);
    }
  }

  if (pairs.length === 0) return [];

  // Standard Patience-Sorting LIS on pair.gIdx
  const tails = [];       // indices into `pairs`
  const prev = new Int32Array(pairs.length).fill(-1);

  for (let i = 0; i < pairs.length; i++) {
    const val = pairs[i].gIdx;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pairs[tails[mid]].gIdx < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const result = [];
  let cur = tails[tails.length - 1];
  while (cur !== -1) {
    result.push(pairs[cur]);
    cur = prev[cur];
  }
  result.reverse();
  return result;
}

/**
 * Run deduplication & sequence-aligned merging across an ordered list of decks.
 */
export function runDeduplication(decks, options = {}) {
  const enabled = options.enabled !== false;
  const threshold = Number(options.similarityThreshold ?? 0.975);
  const ignoreCornerPageNumber = options.ignoreCornerPageNumber !== false;
  const foldAnimations = Boolean(options.foldAnimations);
  const skipBlankSlides = options.skipBlankSlides !== false; // Default ON: skips 1-page blank PPT placeholders
  const skipLowResMosaic = options.skipLowResMosaic !== false;
  const lowResMinWidth = Number(options.lowResMinWidth ?? DEFAULT_LOW_RES_MIN_WIDTH);
  const preferHighRes = options.preferHighRes !== false;
  const keepPolicy = options.keepPolicy === 'last' ? 'last' : 'first';
  // Sequence-aligned in-place revision strategy for re-taught / updated PPTs:
  // 'replace_latest' (default, updates revised slides in-place!), 'keep_both_inline', or 'keep_first'
  const revisionPolicy = options.revisionPolicy || 'replace_latest';
  const separateDedupMode = options.separateDedupMode || 'intra';
  const manualKeepIds = options.manualKeepIds || new Set();
  const manualRemoveIds = options.manualRemoveIds || new Set();

  const allSlides = [];
  const slidesByDeckId = new Map();
  for (let dIdx = 0; dIdx < decks.length; dIdx++) {
    const deck = decks[dIdx];
    const list = deck.slides || [];
    const mapped = [];
    for (let sIdx = 0; sIdx < list.length; sIdx++) {
      const item = {
        ...list[sIdx],
        deckId: deck.id,
        deckTitle: deck.title,
        deckIndex: dIdx,
        slideIndexInDeck: sIdx,
      };
      allSlides.push(item);
      mapped.push(item);
    }
    slidesByDeckId.set(deck.id, mapped);
  }

  function matchSlides(sA, sB) {
    if (isExactDuplicate(sA, sB)) {
      return { matched: true, isExact: true, similarity: 1 };
    }
    if (threshold < 1 && sA.fingerprint && sB.fingerprint) {
      const sim = computeVisualSimilarity(sA.fingerprint, sB.fingerprint, {
        ignoreCornerPageNumber,
        minThreshold: threshold,
      });
      if (sim >= threshold) {
        return { matched: true, isExact: false, similarity: sim };
      }
    }
    return { matched: false, isExact: false, similarity: 0 };
  }

  const mergedRemovals = new Map();
  const intraRemovals = new Map();

  // Logical chapter groups assembled in exact sequential order (solves "pages dumped at back"!)
  const groups = [];

  if (!enabled) {
    for (const deck of decks) {
      const list = slidesByDeckId.get(deck.id) || [];
      if (list.length > 0) {
        groups.push({ deckId: deck.id, title: deck.title, slots: [...list] });
      }
    }
  } else if (allSlides.length > 0) {
    // Pass 1: Blank slide detection (both merged & intra)
    if (skipBlankSlides) {
      for (const s of allSlides) {
        if (s.fingerprint?.isBlank) {
          const rec = {
            reason: 'blank',
            reasonLabel: '空白/纯色页',
            matchedUid: null,
            similarity: 1,
            isCrossDeck: false,
          };
          mergedRemovals.set(s.uid, rec);
          intraRemovals.set(s.uid, rec);
        }
      }
    }

    // Pass 2: Consecutive animation build folding (always intra-deck)
    if (foldAnimations) {
      for (const deck of decks) {
        const list = (slidesByDeckId.get(deck.id) || []).filter((s) => !mergedRemovals.has(s.uid));
        for (let i = 0; i < list.length - 1; i++) {
          const cur = list[i];
          const nxt = list[i + 1];
          if (isExactDuplicate(cur, nxt)) continue;
          const sim = computeVisualSimilarity(cur.fingerprint, nxt.fingerprint, {
            ignoreCornerPageNumber,
          });
          if (sim >= threshold) continue;
          if (isAnimationPrecursor(cur.fingerprint, nxt.fingerprint, { ignoreCornerPageNumber })) {
            const rec = {
              reason: 'animation',
              reasonLabel: '动画增量前页',
              matchedUid: nxt.uid,
              similarity: sim,
              isCrossDeck: false,
            };
            mergedRemovals.set(cur.uid, rec);
            intraRemovals.set(cur.uid, rec);
          }
        }
      }
    }

    // Pass 3a: Intra-deck deduplication (preserving deck-internal page order)
    const intraKeptByDeck = new Map();
    for (const deck of decks) {
      const rawList = slidesByDeckId.get(deck.id) || [];
      const iter = keepPolicy === 'last' ? [...rawList].reverse() : [...rawList];
      const deckKept = [];
      const hashMap = new Map();
      const urlMap = new Map();

      for (const slide of iter) {
        if (intraRemovals.has(slide.uid)) continue;
        let matchedIdx = -1;
        let matched = null;
        let similarity = 0;
        let isExact = false;

        if (slide.byteHash && hashMap.has(slide.byteHash)) {
          matched = hashMap.get(slide.byteHash);
          matchedIdx = deckKept.indexOf(matched);
          similarity = 1;
          isExact = true;
        } else if (slide.canonicalUrl && urlMap.has(slide.canonicalUrl)) {
          matched = urlMap.get(slide.canonicalUrl);
          matchedIdx = deckKept.indexOf(matched);
          similarity = 1;
          isExact = true;
        } else if (threshold < 1 && slide.fingerprint) {
          for (let i = 0; i < deckKept.length; i++) {
            const cand = deckKept[i];
            const sim = computeVisualSimilarity(slide.fingerprint, cand.fingerprint, {
              ignoreCornerPageNumber,
              minThreshold: threshold,
            });
            if (sim >= threshold) {
              matched = cand;
              matchedIdx = i;
              similarity = sim;
              break;
            }
          }
        }

        if (matched) {
          const slideArea = slidePixelArea(slide);
          const matchArea = slidePixelArea(matched);
          if (preferHighRes && slideArea >= matchArea * 1.35 && matchedIdx >= 0) {
            deckKept[matchedIdx] = slide;
            if (slide.byteHash) hashMap.set(slide.byteHash, slide);
            if (slide.canonicalUrl) urlMap.set(slide.canonicalUrl, slide);
            intraRemovals.set(matched.uid, {
              reason: 'low_res_dup',
              reasonLabel: '低清重复页（已保留高清版）',
              matchedUid: slide.uid,
              similarity,
              isCrossDeck: false,
            });
          } else {
            intraRemovals.set(slide.uid, {
              reason: isExact ? 'exact' : 'intra_visual',
              reasonLabel: isExact ? '完全相同（课件内）' : '课件内视觉重复',
              matchedUid: matched.uid,
              similarity,
              isCrossDeck: false,
            });
          }
        } else {
          deckKept.push(slide);
          if (slide.byteHash) hashMap.set(slide.byteHash, slide);
          if (slide.canonicalUrl) urlMap.set(slide.canonicalUrl, slide);
        }
      }

      // Copy intra-deck removals into mergedRemovals too, and keep deck slides in original page order
      const keptOrder = rawList.filter((s) => !intraRemovals.has(s.uid));
      for (const s of rawList) {
        if (intraRemovals.has(s.uid) && !mergedRemovals.has(s.uid)) {
          mergedRemovals.set(s.uid, intraRemovals.get(s.uid));
        }
      }
      intraKeptByDeck.set(deck.id, keptOrder);
    }

    // Pass 3b: Sequence-Aligned In-Place Cross-Deck Merging!
    // Helper to find an existing match across ALL groups for cross-chapter duplicate cover/divider checks
    function findExistingSlideAcrossGroups(slide) {
      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const slots = groups[gIdx].slots;
        for (let sIdx = 0; sIdx < slots.length; sIdx++) {
          const m = matchSlides(slide, slots[sIdx]);
          if (m.matched) {
            return { groupIdx: gIdx, slotIdx: sIdx, cand: slots[sIdx], ...m };
          }
        }
      }
      return null;
    }

    // Foreground-aware structural likeness (0..1) without strict patch veto, used ONLY inside
    // ASYMMETRIC gaps to distinguish "revised version of the same slide" from "unrelated slide on
    // the same white background". Measures foreground/ink overlap (IoU) + content-region similarity.
    function computeCoarseLikeness(fpA, fpB) {
      if (!fpA?.grid || !fpB?.grid || fpA.grid.length !== fpB.grid.length) return 0;
      const gA = fpA.grid;
      const gB = fpB.grid;
      const inkA = ensureInkGrid(fpA);
      const inkB = ensureInkGrid(fpB);
      const bgA = fpA.bgColor;
      const bgB = fpB.bgColor;
      let union = 0;
      let inter = 0;
      let absSum = 0;
      for (let i = 0; i < gA.length; i++) {
        const hasA = inkA[i] > 28 || Math.abs(gA[i] - bgA) > 16;
        const hasB = inkB[i] > 28 || Math.abs(gB[i] - bgB) > 16;
        if (hasA || hasB) {
          union += 1;
          if (hasA && hasB) inter += 1;
          absSum += Math.abs(gA[i] - gB[i]);
        }
      }
      if (union === 0) return 1;
      const iou = inter / union;
      if (iou < 0.35) return 0;
      const fgSim = 1 - absSum / (union * 255);
      return 0.55 * iou + 0.45 * fgSim;
    }

    function pushUnpairedNewSlide(ds, targetSlots) {
      if (skipLowResMosaic && isLowResSlide(ds, lowResMinWidth)) {
        mergedRemovals.set(ds.uid, {
          reason: 'low_res',
          reasonLabel: `低清马赛克页 (${ds.width}×${ds.height})`,
          matchedUid: null,
          similarity: 0,
          isCrossDeck: false,
        });
        return;
      }
      const hit = findExistingSlideAcrossGroups(ds);
      if (hit) {
        const areaD = slidePixelArea(ds);
        const areaC = slidePixelArea(hit.cand);
        if (preferHighRes && areaD >= areaC * 1.35) {
          groups[hit.groupIdx].slots[hit.slotIdx] = ds;
          mergedRemovals.set(hit.cand.uid, {
            reason: 'low_res_dup',
            reasonLabel: '低清重复页（已保留高清版）',
            matchedUid: ds.uid,
            similarity: hit.similarity,
            isCrossDeck: true,
          });
        } else {
          const dIsLowRes = preferHighRes && areaC >= areaD * 1.35;
          mergedRemovals.set(ds.uid, {
            reason: dIsLowRes ? 'low_res_dup' : hit.isExact ? 'exact' : 'cross_visual',
            reasonLabel: dIsLowRes
              ? '低清重复页（已保留高清版）'
              : hit.isExact
                ? '跨课件完全相同'
                : '跨课件视觉重复',
            matchedUid: hit.cand.uid,
            similarity: hit.similarity,
            isCrossDeck: true,
          });
        }
        return;
      }
      targetSlots.push(ds);
    }

    function resolveRevisionPair(gs, ds, targetSlots) {
      const areaG = slidePixelArea(gs);
      const areaD = slidePixelArea(ds);
      const dIsClearlyLowerRes = preferHighRes && areaG >= areaD * 1.35;
      const gIsClearlyLowerRes = preferHighRes && areaD >= areaG * 1.35;
      const sim = computeCoarseLikeness(gs.fingerprint, ds.fingerprint);

      if (dIsClearlyLowerRes) {
        targetSlots.push(gs);
        mergedRemovals.set(ds.uid, {
          reason: 'low_res_dup',
          reasonLabel: '低清重复页（已保留高清版）',
          matchedUid: gs.uid,
          similarity: sim,
          isCrossDeck: true,
        });
      } else if (gIsClearlyLowerRes || revisionPolicy === 'replace_latest') {
        targetSlots.push(ds);
        mergedRemovals.set(gs.uid, {
          reason: gIsClearlyLowerRes ? 'low_res_dup' : 'revision_replaced',
          reasonLabel: gIsClearlyLowerRes
            ? '低清重复页（已保留高清版）'
            : '旧版讲义页（已原位更新为新版）',
          matchedUid: ds.uid,
          similarity: sim,
          isCrossDeck: true,
        });
      } else if (revisionPolicy === 'keep_both_inline') {
        targetSlots.push(gs, ds);
      } else {
        targetSlots.push(gs);
        mergedRemovals.set(ds.uid, {
          reason: 'revision_replaced',
          reasonLabel: '新版修订页（已按策略保留首次版）',
          matchedUid: gs.uid,
          similarity: sim,
          isCrossDeck: true,
        });
      }
    }

    for (const deck of decks) {
      const dSlides = intraKeptByDeck.get(deck.id) || [];
      if (dSlides.length === 0) continue;

      // Search existing groups (preferring most recent with highest monotonic anchor overlap)
      let bestGroup = null;
      let bestAnchors = [];
      let bestScore = 0;

      for (let gIdx = groups.length - 1; gIdx >= 0; gIdx--) {
        const g = groups[gIdx];
        if (g.slots.length === 0) continue;
        const anchors = findMonotonicAnchors(dSlides, g.slots, matchSlides);
        if (anchors.length === 0) continue;
        const minLen = Math.min(dSlides.length, g.slots.length);
        const overlapRatio = anchors.length / Math.max(1, minLen);
        const isRevisionOrContinuation =
          (anchors.length >= 4 && overlapRatio >= 0.25) ||
          (anchors.length >= 3 && overlapRatio >= 0.35) ||
          (minLen <= 5 && anchors.length >= 2 && overlapRatio >= 0.5);

        if (isRevisionOrContinuation) {
          const score = anchors.length + overlapRatio * 10;
          if (score > bestScore) {
            bestScore = score;
            bestGroup = g;
            bestAnchors = anchors;
          }
        }
      }

      if (bestGroup) {
        // === CASE 1: IN-PLACE SEQUENCE-ALIGNED REVISION / CONTINUATION MERGE ===
        const gSlots = bestGroup.slots;
        const newSlots = [];
        let prevD = -1;
        let prevG = -1;

        const boundaries = [
          ...bestAnchors,
          { dIdx: dSlides.length, gIdx: gSlots.length, isSentinel: true },
        ];

        for (const anchor of boundaries) {
          const gapG = gSlots.slice(prevG + 1, anchor.gIdx);
          const gapD = dSlides.slice(prevD + 1, anchor.dIdx);

          if (gapD.length === 0) {
            // Nothing new in this gap -> preserve old slides in place (never lose skipped slides!)
            newSlots.push(...gapG);
          } else if (gapG.length === 0) {
            // Pure insertion / continuation right at this exact page slot!
            for (const ds of gapD) {
              pushUnpairedNewSlide(ds, newSlots);
            }
          } else if (gapG.length === gapD.length) {
            // Exact N-for-N slot alignment (leading, interior, or trailing): guaranteed revision slots!
            for (let k = 0; k < gapG.length; k++) {
              resolveRevisionPair(gapG[k], gapD[k], newSlots);
            }
          } else if (prevG === -1 && prevD === -1) {
            // Asymmetric leading boundary (before first anchor): anchor sits at the TAIL of both gaps.
            // Preserve any unaligned leading prefix so earlier pages are NEVER deleted!
            const pairCount = Math.min(gapG.length, gapD.length);
            if (gapG.length > pairCount) {
              newSlots.push(...gapG.slice(0, gapG.length - pairCount));
            }
            if (gapD.length > pairCount) {
              for (const ds of gapD.slice(0, gapD.length - pairCount)) {
                pushUnpairedNewSlide(ds, newSlots);
              }
            }
            for (let k = 0; k < pairCount; k++) {
              const gs = gapG[gapG.length - pairCount + k];
              const ds = gapD[gapD.length - pairCount + k];
              if (computeCoarseLikeness(gs.fingerprint, ds.fingerprint) >= 0.58) {
                resolveRevisionPair(gs, ds, newSlots);
              } else {
                newSlots.push(gs);
                pushUnpairedNewSlide(ds, newSlots);
              }
            }
          } else if (anchor.isSentinel) {
            // Asymmetric trailing boundary (after last anchor): anchor sits at the HEAD of both gaps.
            // Preserve any unaligned tail (e.g. Deck B ended early OR Deck B continued further)!
            const pairCount = Math.min(gapG.length, gapD.length);
            for (let k = 0; k < pairCount; k++) {
              const gs = gapG[k];
              const ds = gapD[k];
              if (computeCoarseLikeness(gs.fingerprint, ds.fingerprint) >= 0.58) {
                resolveRevisionPair(gs, ds, newSlots);
              } else {
                newSlots.push(gs);
                pushUnpairedNewSlide(ds, newSlots);
              }
            }
            if (gapG.length > pairCount) {
              newSlots.push(...gapG.slice(pairCount));
            }
            if (gapD.length > pairCount) {
              for (const ds of gapD.slice(pairCount)) {
                pushUnpairedNewSlide(ds, newSlots);
              }
            }
          } else {
            // Asymmetric interior gap (bracketed by anchors on BOTH sides):
            // Pair visually related revisions monotonically, keep ALL unmatched gapG slides (zero drops!),
            // and insert unmatched gapD slides in-place at their exact relative order.
            const matchedDForG = new Map();
            const usedD = new Set();
            let searchFromD = 0;
            for (let gi = 0; gi < gapG.length; gi++) {
              let bestDi = -1;
              let bestLike = 0.58;
              for (let di = searchFromD; di < gapD.length; di++) {
                const like = computeCoarseLikeness(gapG[gi].fingerprint, gapD[di].fingerprint);
                if (like >= bestLike) {
                  bestLike = like;
                  bestDi = di;
                }
              }
              if (bestDi !== -1) {
                matchedDForG.set(gi, bestDi);
                usedD.add(bestDi);
                searchFromD = bestDi + 1;
              }
            }

            let nextUnemittedD = 0;
            for (let gi = 0; gi < gapG.length; gi++) {
              if (matchedDForG.has(gi)) {
                const di = matchedDForG.get(gi);
                while (nextUnemittedD < di) {
                  if (!usedD.has(nextUnemittedD)) {
                    pushUnpairedNewSlide(gapD[nextUnemittedD], newSlots);
                  }
                  nextUnemittedD += 1;
                }
                resolveRevisionPair(gapG[gi], gapD[di], newSlots);
                nextUnemittedD = di + 1;
              } else {
                newSlots.push(gapG[gi]);
              }
            }
            while (nextUnemittedD < gapD.length) {
              if (!usedD.has(nextUnemittedD)) {
                pushUnpairedNewSlide(gapD[nextUnemittedD], newSlots);
              }
              nextUnemittedD += 1;
            }
          }

          // Process the matched anchor itself
          if (!anchor.isSentinel) {
            const ds = dSlides[anchor.dIdx];
            const gs = gSlots[anchor.gIdx];
            const areaD = slidePixelArea(ds);
            const areaG = slidePixelArea(gs);

            if (preferHighRes && areaD >= areaG * 1.35) {
              newSlots.push(ds);
              mergedRemovals.set(gs.uid, {
                reason: 'low_res_dup',
                reasonLabel: '低清重复页（已保留高清版）',
                matchedUid: ds.uid,
                similarity: anchor.similarity,
                isCrossDeck: true,
              });
            } else if (keepPolicy === 'last' && !(preferHighRes && areaG >= areaD * 1.35)) {
              newSlots.push(ds);
              mergedRemovals.set(gs.uid, {
                reason: anchor.isExact ? 'exact' : 'cross_visual',
                reasonLabel: anchor.isExact ? '跨课件完全相同' : '跨课件视觉重复',
                matchedUid: ds.uid,
                similarity: anchor.similarity,
                isCrossDeck: true,
              });
            } else {
              const dIsLowRes = preferHighRes && areaG >= areaD * 1.35;
              newSlots.push(gs);
              mergedRemovals.set(ds.uid, {
                reason: dIsLowRes ? 'low_res_dup' : anchor.isExact ? 'exact' : 'cross_visual',
                reasonLabel: dIsLowRes
                  ? '低清重复页（已保留高清版）'
                  : anchor.isExact
                    ? '跨课件完全相同'
                    : '跨课件视觉重复',
                matchedUid: gs.uid,
                similarity: anchor.similarity,
                isCrossDeck: true,
              });
            }
          }

          prevD = anchor.dIdx;
          prevG = anchor.gIdx;
        }

        bestGroup.slots = newSlots;
      } else {
        // === CASE 2: GENUINELY NEW CHAPTER / PART DECK ===
        const keptForNewGroup = [];
        for (const ds of dSlides) {
          const hit = findExistingSlideAcrossGroups(ds);
          if (hit) {
            const areaD = slidePixelArea(ds);
            const areaC = slidePixelArea(hit.cand);
            if (preferHighRes && areaD >= areaC * 1.35) {
              // Swap low-res slide in earlier group with this HD slide IN-PLACE!
              groups[hit.groupIdx].slots[hit.slotIdx] = ds;
              mergedRemovals.set(hit.cand.uid, {
                reason: 'low_res_dup',
                reasonLabel: '低清重复页（已保留高清版）',
                matchedUid: ds.uid,
                similarity: hit.similarity,
                isCrossDeck: true,
              });
            } else {
              const dIsLowRes = preferHighRes && areaC >= areaD * 1.35;
              mergedRemovals.set(ds.uid, {
                reason: dIsLowRes ? 'low_res_dup' : hit.isExact ? 'exact' : 'cross_visual',
                reasonLabel: dIsLowRes
                  ? '低清重复页（已保留高清版）'
                  : hit.isExact
                    ? '跨课件完全相同'
                    : '跨课件视觉重复',
                matchedUid: hit.cand.uid,
                similarity: hit.similarity,
                isCrossDeck: true,
              });
            }
          } else {
            keptForNewGroup.push(ds);
          }
        }

        if (keptForNewGroup.length > 0) {
          groups.push({
            deckId: deck.id,
            title: deck.title,
            slots: keptForNewGroup,
          });
        }
      }
    }

    // Pass 4: Filter any remaining standalone unreadable low-res mosaic slides (< 400px wide)
    if (skipLowResMosaic) {
      for (const g of groups) {
        g.slots = g.slots.filter((s) => {
          if (isLowResSlide(s, lowResMinWidth)) {
            mergedRemovals.set(s.uid, {
              reason: 'low_res',
              reasonLabel: `低清马赛克页 (${s.width}×${s.height})`,
              matchedUid: null,
              similarity: 0,
              isCrossDeck: false,
            });
            return false;
          }
          return true;
        });
      }
    }
  }

  // Resolve removal chains for inspector & manual restoration
  const slideByUid = new Map(allSlides.map((s) => [s.uid, s]));

  function resolveFinalMatched(uid) {
    let cur = uid;
    const visited = new Set();
    while (cur && mergedRemovals.has(cur) && !manualKeepIds.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      cur = mergedRemovals.get(cur).matchedUid;
    }
    return cur ? slideByUid.get(cur) || null : null;
  }

  // Assemble final mergedSlides from ordered groups + apply manual overrides IN-PLACE!
  const restoredByTargetUid = new Map();
  const orphanRestored = [];
  for (const uid of manualKeepIds) {
    if (manualRemoveIds.has(uid)) continue;
    const rec = mergedRemovals.get(uid);
    const slide = slideByUid.get(uid);
    if (!rec || !slide) continue;
    const target = resolveFinalMatched(rec.matchedUid);
    if (target) {
      if (!restoredByTargetUid.has(target.uid)) restoredByTargetUid.set(target.uid, []);
      restoredByTargetUid.get(target.uid).push(slide);
    } else {
      orphanRestored.push(slide);
    }
  }

  const mergedSlides = [];
  const mergedBookmarks = [];
  const includedUids = new Set();

  for (const g of groups) {
    let groupStartIndex = -1;
    for (const s of g.slots) {
      if (manualRemoveIds.has(s.uid)) continue;
      if (groupStartIndex === -1) groupStartIndex = mergedSlides.length;
      mergedSlides.push(s);
      includedUids.add(s.uid);

      // Insert any manually restored slides right next to their matched slide (in-place!)
      const restoredHere = restoredByTargetUid.get(s.uid);
      if (restoredHere) {
        for (const rs of restoredHere) {
          if (!includedUids.has(rs.uid)) {
            mergedSlides.push(rs);
            includedUids.add(rs.uid);
          }
        }
      }
    }
    if (groupStartIndex !== -1) {
      mergedBookmarks.push({
        deckId: g.deckId,
        title: g.title,
        pageIndex: groupStartIndex,
      });
    }
  }

  for (const rs of orphanRestored) {
    if (!includedUids.has(rs.uid)) {
      mergedSlides.push(rs);
      includedUids.add(rs.uid);
    }
  }

  // Build removedItems list & accurate stats
  const removedItems = [];
  let exactCount = 0;
  let crossDeckCount = 0;
  let intraDeckCount = 0;
  let revisionReplacedCount = 0;
  let lowResCount = 0;
  let animationCount = 0;
  let blankCount = 0;
  let manualRemovedCount = 0;

  for (const slide of allSlides) {
    if (includedUids.has(slide.uid)) continue;

    if (manualRemoveIds.has(slide.uid)) {
      manualRemovedCount += 1;
      removedItems.push({
        slide,
        matchedSlide: null,
        similarity: 0,
        reason: 'manual',
        reasonLabel: '手动剔除',
        isCrossDeck: false,
      });
      continue;
    }

    const rec = mergedRemovals.get(slide.uid);
    if (!rec) continue;

    if (rec.reason === 'exact') exactCount += 1;
    else if (rec.reason === 'cross_visual') crossDeckCount += 1;
    else if (rec.reason === 'intra_visual') intraDeckCount += 1;
    else if (rec.reason === 'revision_replaced') revisionReplacedCount += 1;
    else if (rec.reason === 'low_res' || rec.reason === 'low_res_dup') lowResCount += 1;
    else if (rec.reason === 'animation') animationCount += 1;
    else if (rec.reason === 'blank') blankCount += 1;

    removedItems.push({
      slide,
      matchedSlide: resolveFinalMatched(rec.matchedUid),
      similarity: rec.similarity,
      reason: rec.reason,
      reasonLabel: rec.reasonLabel,
      isCrossDeck: rec.isCrossDeck,
    });
  }

  // Build separate courseware plans (preserving strict deck-internal page sequence)
  const separateDecks = [];
  let separateTotalPages = 0;

  for (const deck of decks) {
    const rawSlides = slidesByDeckId.get(deck.id) || [];
    const keptSlides = [];

    for (const slide of rawSlides) {
      if (manualRemoveIds.has(slide.uid)) continue;
      if (manualKeepIds.has(slide.uid)) {
        keptSlides.push(slide);
        continue;
      }

      if (separateDedupMode === 'none') {
        keptSlides.push(slide);
      } else if (separateDedupMode === 'sync') {
        if (includedUids.has(slide.uid)) {
          keptSlides.push(slide);
        }
      } else {
        // 'intra': keep each separate deck internally complete & sequential
        if (!intraRemovals.has(slide.uid)) {
          keptSlides.push(slide);
        }
      }
    }

    const lowResInDeck = keptSlides.filter((s) => isLowResSlide(s, lowResMinWidth)).length;
    separateTotalPages += keptSlides.length;
    separateDecks.push({
      id: deck.id,
      title: deck.title,
      sourceLabel: deck.sourceLabel || '',
      rawCount: rawSlides.length,
      keptCount: keptSlides.length,
      removedCount: rawSlides.length - keptSlides.length,
      lowResCount: lowResInDeck,
      resolutionMeta: deck.resolutionMeta || null,
      slides: keptSlides,
    });
  }

  return {
    mergedSlides,
    mergedBookmarks,
    separateDecks,
    removedItems,
    stats: {
      totalDecks: decks.length,
      rawTotalPages: allSlides.length,
      mergedKeptPages: mergedSlides.length,
      mergedRemovedPages: allSlides.length - mergedSlides.length,
      exactCount,
      crossDeckCount,
      intraDeckCount,
      revisionReplacedCount,
      lowResCount,
      animationCount,
      blankCount,
      manualRemovedCount,
      separateTotalPages,
    },
  };
}
