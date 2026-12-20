/**
 * Smart multi-layer slide deduplication engine for Changjiang Yuketang courseware.
 *
 * Pure JS (zero DOM dependencies) so it executes in milliseconds in the browser
 * whenever the user adjusts sliders/toggles and is fully unit-testable in Node.js.
 *
 * Layers:
 *  1. Optional low-resolution mosaic filter (width < 400px, e.g. 128x72 thumbnails)
 *  2. Exact deduplication (canonical URL / byte hash)
 *  3. Foreground-aware perceptual visual similarity (32x24 grayscale grid + exact triangle-inequality prefilter)
 *     + Cross-resolution smoothed matching (matches 128x72 / 512x288 blurred versions against 1280x720 HD!)
 *  4. HD-Always-Wins policy: when a low-res slide matches an HD slide, ALWAYS keeps the HD version!
 *  5. Optional consecutive PPT animation build folding (keeps final complete slide)
 *  6. Optional blank / pure-color slide filtering
 *  7. Dual output plans:
 *     - Merged PDF (cross-deck + intra-deck dedup, with chapter bookmarks)
 *     - Separate PDFs (configurable: intra-deck dedup | sync with merged | raw original)
 */

export const GRID_W = 32;
export const GRID_H = 24;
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
 * Build statistical fingerprint metadata (bgColor, fgCount, isBlank, 4x4 blockMeans) from a 32x24 grayscale grid.
 */
export function analyzeGrayscaleGrid(grid) {
  const bins = new Uint16Array(32);
  for (let i = 0; i < grid.length; i++) {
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
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (v >= lo && v <= hi) {
      bgSum += v;
      bgCnt += 1;
    }
  }
  const bgColor = bgCnt > 0 ? Math.round(bgSum / bgCnt) : 255;

  let fgCount = 0;
  for (let i = 0; i < grid.length; i++) {
    if (Math.abs(grid[i] - bgColor) > 16) {
      fgCount += 1;
    }
  }

  // 4x4 coarse block means (each block is 8x6 = 48 pixels) for mathematically exact
  // triangle-inequality early rejection (immune to flat-background JPEG noise)
  const blockMeans = new Float32Array(16);
  for (let by = 0; by < 4; by++) {
    for (let bx = 0; bx < 4; bx++) {
      let sum = 0;
      const y0 = by * 6;
      const x0 = bx * 8;
      for (let dy = 0; dy < 6; dy++) {
        const row = (y0 + dy) * GRID_W + x0;
        for (let dx = 0; dx < 8; dx++) {
          sum += grid[row + dx];
        }
      }
      blockMeans[by * 4 + bx] = sum / 48;
    }
  }

  return {
    bgColor,
    fgCount,
    isBlank: fgCount <= 3,
    blockMeans,
  };
}

function isCornerMaskPixel(k) {
  const x = k % GRID_W;
  const y = (k / GRID_W) | 0;
  return x >= 26 && y >= 20;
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
 * Cross-resolution similarity over 16x12 (2x2 box-averaged) grids using BOTH full-frame L1
 * and interior-content cosine correlation (excludes top/bottom PowerPoint template header/footer chrome
 * from dominating cosine similarity so two different slides with the same template don't falsely match).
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

  for (let by = 0; by < 12; by++) {
    for (let bx = 0; bx < 16; bx++) {
      if (ignoreCorner && bx >= 13 && by >= 10) continue;

      const x0 = bx * 2;
      const y0 = by * 2;
      const i00 = y0 * GRID_W + x0;
      const i01 = i00 + 1;
      const i10 = i00 + GRID_W;
      const i11 = i10 + 1;

      const mA = (gA[i00] + gA[i01] + gA[i10] + gA[i11]) * 0.25;
      const mB = (gB[i00] + gB[i01] + gB[i10] + gB[i11]) * 0.25;

      total += 1;
      const diff = Math.abs(mA - mB);
      l1DiffSum += diff;

      const dA = mA - bgA;
      const dB = mB - bgB;
      fullDot += dA * dB;
      fullNormA += dA * dA;
      fullNormB += dB * dB;

      // Interior slide body (rows 2..9, cols 1..14) avoids shared header/footer template chrome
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

  // Require strong agreement on BOTH full frame and interior slide body (no artificial inflation!)
  return Math.max(0, Math.min(1, Math.min(l1Sim, innerL1, 0.5 * fullCos + 0.5 * innerCos)));
}

/**
 * Compute foreground-aware visual similarity in [0, 1] between two slide fingerprints.
 */
export function computeVisualSimilarity(fpA, fpB, options = {}) {
  if (!fpA?.grid || !fpB?.grid) return 0;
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

  // Exact triangle-inequality coarse prefilter (bypass tight bound for cross-res blurred pairs)
  if (!crossRes && minThreshold > 0 && fpA.blockMeans && fpB.blockMeans) {
    const bmA = fpA.blockMeans;
    const bmB = fpB.blockMeans;
    let blockDiffSum = 0;
    const blockCount = ignoreCorner ? 15 : 16;
    for (let b = 0; b < blockCount; b++) {
      blockDiffSum += Math.abs(bmA[b] - bmB[b]);
    }
    const totalUnmasked = ignoreCorner ? GRID_LEN - 24 : GRID_LEN;
    const upperBoundSimL1 = 1 - (blockDiffSum * 48) / (totalUnmasked * 255);
    if (upperBoundSimL1 + 1e-6 < minThreshold) {
      return 0;
    }
  }

  const gA = fpA.grid;
  const gB = fpB.grid;
  const bgA = fpA.bgColor;
  const bgB = fpB.bgColor;

  let totalPixels = 0;
  let totalDiff = 0;
  let unionCount = 0;
  let unionDiffSum = 0;
  let unionMatchCount = 0;

  for (let k = 0; k < GRID_LEN; k++) {
    if (ignoreCorner && isCornerMaskPixel(k)) continue;
    totalPixels += 1;

    const a = gA[k];
    const b = gB[k];
    const diff = Math.abs(a - b);
    totalDiff += diff;

    const isFgA = Math.abs(a - bgA) > 16;
    const isFgB = Math.abs(b - bgB) > 16;
    if (isFgA || isFgB) {
      unionCount += 1;
      unionDiffSum += diff;
      if (diff <= 20) {
        unionMatchCount += 1;
      }
    }
  }

  const simL1 = totalPixels > 0 ? 1 - totalDiff / (totalPixels * 255) : 0;

  let regularScore;
  if (unionCount < 8) {
    const bgSim = 1 - Math.abs(bgA - bgB) / 255;
    regularScore = Math.max(0, Math.min(1, Math.min(simL1, bgSim)));
  } else {
    const fgSim = 1 - unionDiffSum / (unionCount * 255);
    const fgMatchRatio = unionMatchCount / unionCount;
    const fgCombined = 0.55 * fgSim + 0.45 * fgMatchRatio;
    regularScore = Math.max(0, Math.min(1, Math.min(simL1, fgCombined)));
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
  if (!fpPrev?.grid || !fpNext?.grid) return false;
  const ignoreCorner = options.ignoreCornerPageNumber !== false;

  if (fpPrev.width > 0 && fpPrev.height > 0 && fpNext.width > 0 && fpNext.height > 0) {
    const arA = fpPrev.width / fpPrev.height;
    const arB = fpNext.width / fpNext.height;
    if (Math.abs(arA - arB) / Math.max(arA, arB) > 0.04) return false;
  }

  if (Math.abs(fpPrev.bgColor - fpNext.bgColor) > 12) return false;
  if (fpPrev.fgCount < 6) return false;

  const gA = fpPrev.grid;
  const gB = fpNext.grid;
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

    const aIsFg = Math.abs(a - bgA) > 18;
    const bIsFg = Math.abs(b - bgB) > 22;

    if (aIsFg) {
      fgPrev += 1;
      if (diff <= 18) {
        preserved += 1;
      }
    } else if (bIsFg && diff > 20) {
      addedFg += 1;
    }

    if (diff > 20) {
      changedTotal += 1;
    }
  }

  if (fgPrev < 6) return false;
  const preservedRatio = preserved / fgPrev;
  const addedRatio = addedFg / fgPrev;
  const pureAdditionRatio = changedTotal > 0 ? addedFg / changedTotal : 0;

  return (
    preservedRatio >= 0.91 &&
    addedFg >= 10 &&
    addedRatio >= 0.04 &&
    pureAdditionRatio >= 0.78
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
 * Run deduplication across an ordered list of decks.
 */
export function runDeduplication(decks, options = {}) {
  const enabled = options.enabled !== false;
  const threshold = Number(options.similarityThreshold ?? 0.975);
  const ignoreCornerPageNumber = options.ignoreCornerPageNumber !== false;
  const foldAnimations = Boolean(options.foldAnimations);
  const skipBlankSlides = Boolean(options.skipBlankSlides);
  const skipLowResMosaic = options.skipLowResMosaic !== false; // Default ON: prevents 128x72 thumbnails polluting merged PDF
  const lowResMinWidth = Number(options.lowResMinWidth ?? DEFAULT_LOW_RES_MIN_WIDTH);
  const preferHighRes = options.preferHighRes !== false; // Default ON: HD always beats low-res duplicates
  const keepPolicy = options.keepPolicy === 'last' ? 'last' : 'first';
  const separateDedupMode = options.separateDedupMode || 'intra';
  const manualKeepIds = options.manualKeepIds || new Set();
  const manualRemoveIds = options.manualRemoveIds || new Set();

  const allSlides = [];
  for (let dIdx = 0; dIdx < decks.length; dIdx++) {
    const deck = decks[dIdx];
    const list = deck.slides || [];
    for (let sIdx = 0; sIdx < list.length; sIdx++) {
      allSlides.push({
        ...list[sIdx],
        deckId: deck.id,
        deckTitle: deck.title,
        deckIndex: dIdx,
        slideIndexInDeck: sIdx,
      });
    }
  }

  const mergedRemovals = new Map();
  const intraRemovals = new Map();

  if (enabled && allSlides.length > 0) {
    // Pass 1: Blank slide detection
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
        const list = allSlides.filter((s) => s.deckId === deck.id && !mergedRemovals.has(s.uid));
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

    // Pass 3: Exact & Visual deduplication (with HD-Always-Wins swap!)
    const iterOrder =
      keepPolicy === 'last' ? [...allSlides].reverse() : [...allSlides];

    // 3a. Intra-deck deduplication
    const keptByDeck = new Map();
    const keptByDeckExactHash = new Map();
    const keptByDeckExactUrl = new Map();

    for (const slide of iterOrder) {
      if (intraRemovals.has(slide.uid)) continue;
      const dId = slide.deckId;
      if (!keptByDeck.has(dId)) {
        keptByDeck.set(dId, []);
        keptByDeckExactHash.set(dId, new Map());
        keptByDeckExactUrl.set(dId, new Map());
      }
      const deckKept = keptByDeck.get(dId);
      const hashMap = keptByDeckExactHash.get(dId);
      const urlMap = keptByDeckExactUrl.get(dId);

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
          // Keep the higher-resolution slide instead!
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

    // 3b. Global (merged) deduplication across all decks
    const globalKept = [];
    const globalHashMap = new Map();
    const globalUrlMap = new Map();

    for (const slide of iterOrder) {
      if (mergedRemovals.has(slide.uid)) continue;

      let matchedIdx = -1;
      let matched = null;
      let similarity = 0;
      let isExact = false;

      if (slide.byteHash && globalHashMap.has(slide.byteHash)) {
        matched = globalHashMap.get(slide.byteHash);
        matchedIdx = globalKept.indexOf(matched);
        similarity = 1;
        isExact = true;
      } else if (slide.canonicalUrl && globalUrlMap.has(slide.canonicalUrl)) {
        matched = globalUrlMap.get(slide.canonicalUrl);
        matchedIdx = globalKept.indexOf(matched);
        similarity = 1;
        isExact = true;
      } else if (threshold < 1 && slide.fingerprint) {
        for (let i = 0; i < globalKept.length; i++) {
          const cand = globalKept[i];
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
        const isCrossDeck = matched.deckId !== slide.deckId;
        const slideArea = slidePixelArea(slide);
        const matchArea = slidePixelArea(matched);

        if (preferHighRes && slideArea >= matchArea * 1.35 && matchedIdx >= 0) {
          // HD-Always-Wins: swap out the low-res slide in favor of the HD slide!
          globalKept[matchedIdx] = slide;
          if (slide.byteHash) globalHashMap.set(slide.byteHash, slide);
          if (slide.canonicalUrl) globalUrlMap.set(slide.canonicalUrl, slide);
          mergedRemovals.set(matched.uid, {
            reason: 'low_res_dup',
            reasonLabel: '低清重复页（已保留高清版）',
            matchedUid: slide.uid,
            similarity,
            isCrossDeck,
          });
        } else {
          const slideIsLowRes = preferHighRes && matchArea >= slideArea * 1.35;
          mergedRemovals.set(slide.uid, {
            reason: slideIsLowRes
              ? 'low_res_dup'
              : isExact
                ? 'exact'
                : isCrossDeck
                  ? 'cross_visual'
                  : 'intra_visual',
            reasonLabel: slideIsLowRes
              ? '低清重复页（已保留高清版）'
              : isExact
                ? isCrossDeck
                  ? '跨课件完全相同'
                  : '课件内完全相同'
                : isCrossDeck
                  ? '跨课件视觉重复'
                  : '课件内视觉重复',
            matchedUid: matched.uid,
            similarity,
            isCrossDeck,
          });
        }
      } else {
        globalKept.push(slide);
        if (slide.byteHash) globalHashMap.set(slide.byteHash, slide);
        if (slide.canonicalUrl) globalUrlMap.set(slide.canonicalUrl, slide);
      }
    }

    // Pass 4: Filter remaining standalone unreadable low-res mosaic slides (< 400px wide, e.g. 128x72)
    if (skipLowResMosaic) {
      for (const s of allSlides) {
        if (!mergedRemovals.has(s.uid) && isLowResSlide(s, lowResMinWidth)) {
          mergedRemovals.set(s.uid, {
            reason: 'low_res',
            reasonLabel: `低清马赛克页 (${s.width}×${s.height})`,
            matchedUid: null,
            similarity: 0,
            isCrossDeck: false,
          });
        }
      }
    }
  }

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

  const mergedSlides = [];
  const removedItems = [];
  const mergedBookmarks = [];
  const seenDeckBookmark = new Set();

  let exactCount = 0;
  let crossDeckCount = 0;
  let intraDeckCount = 0;
  let lowResCount = 0;
  let animationCount = 0;
  let blankCount = 0;
  let manualRemovedCount = 0;

  for (const slide of allSlides) {
    const isManualRemoved = manualRemoveIds.has(slide.uid);
    const isManualKept = manualKeepIds.has(slide.uid);
    const autoRec = mergedRemovals.get(slide.uid);

    if (isManualRemoved) {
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

    if (autoRec && !isManualKept) {
      if (autoRec.reason === 'exact') exactCount += 1;
      else if (autoRec.reason === 'cross_visual') crossDeckCount += 1;
      else if (autoRec.reason === 'intra_visual') intraDeckCount += 1;
      else if (autoRec.reason === 'low_res' || autoRec.reason === 'low_res_dup') lowResCount += 1;
      else if (autoRec.reason === 'animation') animationCount += 1;
      else if (autoRec.reason === 'blank') blankCount += 1;

      removedItems.push({
        slide,
        matchedSlide: resolveFinalMatched(autoRec.matchedUid),
        similarity: autoRec.similarity,
        reason: autoRec.reason,
        reasonLabel: autoRec.reasonLabel,
        isCrossDeck: autoRec.isCrossDeck,
      });
      continue;
    }

    if (!seenDeckBookmark.has(slide.deckId)) {
      seenDeckBookmark.add(slide.deckId);
      mergedBookmarks.push({
        deckId: slide.deckId,
        title: slide.deckTitle,
        pageIndex: mergedSlides.length,
      });
    }
    mergedSlides.push(slide);
  }

  // Build separate courseware plans
  const separateDecks = [];
  let separateTotalPages = 0;

  for (const deck of decks) {
    const rawSlides = allSlides.filter((s) => s.deckId === deck.id);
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
        if (!mergedRemovals.has(slide.uid)) {
          keptSlides.push(slide);
        }
      } else {
        // 'intra': keep deck intact internally (only deduplicate within this deck)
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
      lowResCount,
      animationCount,
      blankCount,
      manualRemovedCount,
      separateTotalPages,
    },
  };
}
