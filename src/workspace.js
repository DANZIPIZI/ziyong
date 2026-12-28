/**
 * Workspace UI Controller for Changjiang Yuketang Courseware Helper.
 *
 * Orchestrates:
 *  - Course discovery & multi-source courseware scanning
 *  - Local image folder/file import (for offline dedup & merge)
 *  - Concurrent slide fetching & fingerprinting
 *  - Instant interactive deduplication preview & manual overrides
 *  - Dual export: Merged PDF (with bookmarks) + Separate PDFs (folder write OR ZIP/individual download)
 */

import { runDeduplication } from './lib/dedup-engine.js';
import { fetchAndAnalyzeDecks } from './lib/image-utils.js';
import { buildSlidesPdf } from './lib/pdf-builder.js';
import {
  formatBytes,
  formatTimestamp,
  normalizeOrigin,
  padNumber,
  parseClassroomFromInput,
  sanitizeFilename,
} from './lib/utils.js';
import { fetchCourses, scanCourseware } from './lib/yuketang-api.js';
import { buildZip } from './lib/zip-builder.js';

const state = {
  origin: 'https://changjiang.yuketang.cn',
  courses: [],
  selectedCourse: null,
  currentCourseName: '长江雨课堂课程',
  decks: [],              // Scanned / imported decks
  selectedDeckIds: new Set(),
  sourceFilter: 'all',
  deckSearch: '',
  analyzedDecks: [],      // Fetched decks with media + fingerprints (in active deck order)
  analyzedDeckCache: new Map(), // deckId -> analyzedDeck (keeps order/checkbox toggles instant)
  failedSlides: [],       // Slides that permanently failed after retry pass
  mediaCache: new Map(),  // `${url}::${qualityMode}::v13` -> processed image payload
  dedupResult: null,
  dedupView: 'removed',   // 'removed' | 'kept'
  manualKeepIds: new Set(),
  manualRemoveIds: new Set(),
  capturedDecks: [],
  busy: false,
};

// DOM References
const $ = (id) => document.getElementById(id);

const els = {
  originInput: $('originInput'),
  loginPill: $('loginPill'),
  loginPillText: $('loginPillText'),
  refreshCoursesBtn: $('refreshCoursesBtn'),
  importLocalBtn: $('importLocalBtn'),
  localFileInput: $('localFileInput'),
  capturedInfoTag: $('capturedInfoTag'),

  courseSearchInput: $('courseSearchInput'),
  courseList: $('courseList'),
  manualClassroomInput: $('manualClassroomInput'),
  scanChapterCheck: $('scanChapterCheck'),
  scanCoursewareBtn: $('scanCoursewareBtn'),
  loadCapturedOnlyBtn: $('loadCapturedOnlyBtn'),

  dedupEnabledCheck: $('dedupEnabledCheck'),
  dedupControlsWrap: $('dedupControlsWrap'),
  thresholdSlider: $('thresholdSlider'),
  thresholdVal: $('thresholdVal'),
  ignoreCornerCheck: $('ignoreCornerCheck'),
  foldAnimCheck: $('foldAnimCheck'),
  skipLowResCheck: $('skipLowResCheck'),
  skipBlankCheck: $('skipBlankCheck'),
  revisionPolicySelect: $('revisionPolicySelect'),
  keepPolicySelect: $('keepPolicySelect'),
  separateDedupSelect: $('separateDedupSelect'),
  qualityModeSelect: $('qualityModeSelect'),
  addBookmarksCheck: $('addBookmarksCheck'),
  skipMosaicSeparateCheck: $('skipMosaicSeparateCheck'),
  failedSlidesBanner: $('failedSlidesBanner'),
  failedSlidesTitle: $('failedSlidesTitle'),
  failedSlidesBody: $('failedSlidesBody'),
  retryFailedSlidesBtn: $('retryFailedSlidesBtn'),
  lowResWarnBanner: $('lowResWarnBanner'),
  lowResWarnTitle: $('lowResWarnTitle'),
  lowResWarnBody: $('lowResWarnBody'),
  lowResDiagBox: $('lowResDiagBox'),
  toggleDiagBtn: $('toggleDiagBtn'),

  progressBanner: $('progressBanner'),
  progressText: $('progressText'),
  progressPct: $('progressPct'),
  progressFill: $('progressFill'),

  tabBadgeDecks: $('tabBadgeDecks'),
  tabBadgeDedup: $('tabBadgeDedup'),
  tabBadgeExport: $('tabBadgeExport'),

  selectAllDecksBtn: $('selectAllDecksBtn'),
  unselectAllDecksBtn: $('unselectAllDecksBtn'),
  sortAscBtn: $('sortAscBtn'),
  sortDescBtn: $('sortDescBtn'),
  sortTitleBtn: $('sortTitleBtn'),
  deckSearchInput: $('deckSearchInput'),
  deckList: $('deckList'),
  deckSelectionSummary: $('deckSelectionSummary'),
  fetchAndPreviewBtn: $('fetchAndPreviewBtn'),
  fetchAndGoExportBtn: $('fetchAndGoExportBtn'),

  statRawPages: $('statRawPages'),
  statDeckCount: $('statDeckCount'),
  statMergedKept: $('statMergedKept'),
  statRemoved: $('statRemoved'),
  statDedupRatio: $('statDedupRatio'),
  statSeparatePages: $('statSeparatePages'),
  statSeparateModeNote: $('statSeparateModeNote'),
  removedViewCount: $('removedViewCount'),
  keptViewCount: $('keptViewCount'),
  resetManualOverridesBtn: $('resetManualOverridesBtn'),
  gotoExportFromDedupBtn: $('gotoExportFromDedupBtn'),
  dedupBreakdownBar: $('dedupBreakdownBar'),
  dedupContentContainer: $('dedupContentContainer'),

  exportHeroSummary: $('exportHeroSummary'),
  saveBothToFolderBtn: $('saveBothToFolderBtn'),
  downloadBothBrowserBtn: $('downloadBothBrowserBtn'),
  mergedFilenameInput: $('mergedFilenameInput'),
  mergedMetaInfo: $('mergedMetaInfo'),
  downloadMergedOnlyBtn: $('downloadMergedOnlyBtn'),
  separateZipFilenameInput: $('separateZipFilenameInput'),
  separateMetaInfo: $('separateMetaInfo'),
  downloadSeparateZipBtn: $('downloadSeparateZipBtn'),
  separateDeckExportList: $('separateDeckExportList'),

  lightbox: $('lightbox'),
  lightboxImg: $('lightboxImg'),
  lightboxCaption: $('lightboxCaption'),
  lightboxCloseBtn: $('lightboxCloseBtn'),
  toast: $('toast'),
};

let toastTimer = null;
function showToast(msg, type = 'info') {
  els.toast.textContent = msg;
  els.toast.className = `toast show ${type === 'error' ? 'error' : type === 'success' ? 'success' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.remove('show');
  }, 3600);
}

function setProgress(show, text = '', pct = 0) {
  if (!show) {
    els.progressBanner.classList.remove('show');
    return;
  }
  els.progressBanner.classList.add('show');
  els.progressText.textContent = text;
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  els.progressPct.textContent = `${clamped}%`;
  els.progressFill.style.width = `${clamped}%`;
}

function setBusy(flag) {
  state.busy = flag;
  els.scanCoursewareBtn.disabled = flag;
  els.refreshCoursesBtn.disabled = flag;
  els.fetchAndPreviewBtn.disabled = flag || state.selectedDeckIds.size === 0;
  els.fetchAndGoExportBtn.disabled = flag || state.selectedDeckIds.size === 0;
  if (els.retryFailedSlidesBtn) els.retryFailedSlidesBtn.disabled = flag;
  const ready = !flag && Boolean(state.dedupResult && state.dedupResult.stats.rawTotalPages > 0);
  els.saveBothToFolderBtn.disabled = !ready;
  els.downloadBothBrowserBtn.disabled = !ready;
  els.downloadMergedOnlyBtn.disabled = !ready || (state.dedupResult?.mergedSlides.length || 0) === 0;
  els.downloadSeparateZipBtn.disabled = !ready;
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${tabName}`);
  });
}

function openLightbox(src, caption) {
  els.lightboxImg.src = src;
  els.lightboxCaption.textContent = caption || '幻灯片预览';
  els.lightbox.classList.add('show');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getDedupOptions() {
  return {
    enabled: els.dedupEnabledCheck.checked,
    similarityThreshold: Number(els.thresholdSlider.value) / 100,
    ignoreCornerPageNumber: els.ignoreCornerCheck.checked,
    foldAnimations: els.foldAnimCheck.checked,
    skipLowResMosaic: els.skipLowResCheck.checked,
    preferHighRes: true,
    skipBlankSlides: els.skipBlankCheck.checked,
    revisionPolicy: els.revisionPolicySelect.value,
    keepPolicy: els.keepPolicySelect.value,
    separateDedupMode: els.separateDedupSelect.value,
    manualKeepIds: state.manualKeepIds,
    manualRemoveIds: state.manualRemoveIds,
  };
}

async function refreshCapturedDecks() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_CAPTURED_DECKS' });
    state.capturedDecks = resp?.decks || [];
    if (state.capturedDecks.length > 0) {
      els.capturedInfoTag.textContent = `实时捕获 ${state.capturedDecks.length} 份`;
      els.capturedInfoTag.style.display = 'inline';
    } else {
      els.capturedInfoTag.style.display = 'none';
    }
  } catch {
    state.capturedDecks = [];
  }
}

/* ===========================
 * 1. Course List & Scanning
 * =========================== */

function renderCourseList() {
  const q = els.courseSearchInput.value.trim().toLowerCase();
  const filtered = state.courses.filter((c) => {
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.className.toLowerCase().includes(q) ||
      c.teacherName.toLowerCase().includes(q) ||
      c.classroomId.includes(q)
    );
  });

  if (filtered.length === 0) {
    els.courseList.innerHTML = `<div style="padding:16px;text-align:center;color:#64748b;font-size:12.5px;">${
      state.courses.length === 0
        ? '未获取到课程（请确认已在浏览器登录长江雨课堂）'
        : '无匹配课程'
    }</div>`;
    return;
  }

  els.courseList.innerHTML = filtered
    .map((c) => {
      const active = state.selectedCourse?.classroomId === c.classroomId ? 'active' : '';
      const metaParts = [];
      if (c.className) metaParts.push(c.className);
      if (c.teacherName) metaParts.push(`教师：${c.teacherName}`);
      metaParts.push(`ID: ${c.classroomId}`);
      return `
        <div class="course-item ${active}" data-cid="${escapeHtml(c.classroomId)}">
          <div class="course-name">${escapeHtml(c.name)}</div>
          <div class="course-meta">${escapeHtml(metaParts.join(' · '))}</div>
        </div>
      `;
    })
    .join('');

  els.courseList.querySelectorAll('.course-item').forEach((item) => {
    item.addEventListener('click', () => {
      const cid = item.dataset.cid;
      const found = state.courses.find((c) => c.classroomId === cid);
      if (found) {
        state.selectedCourse = found;
        state.currentCourseName = found.name;
        els.manualClassroomInput.value = '';
        renderCourseList();
        updateDefaultExportFilenames();
      }
    });
  });
}

async function loadCourses(preselectClassroomId = '') {
  state.origin = normalizeOrigin(els.originInput.value);
  els.originInput.value = state.origin;
  els.loginPill.className = 'status-pill';
  els.loginPillText.textContent = '正在读取雨课堂课程...';
  els.courseList.innerHTML = '<div style="padding:18px;text-align:center;color:#64748b;">正在连接长江雨课堂...</div>';

  try {
    const courses = await fetchCourses(state.origin);
    state.courses = courses;
    els.loginPill.className = 'status-pill ok';
    els.loginPillText.textContent = `已登录 · ${courses.length} 门课程`;

    if (preselectClassroomId) {
      const match = courses.find((c) => c.classroomId === String(preselectClassroomId));
      if (match) {
        state.selectedCourse = match;
        state.currentCourseName = match.name;
      } else {
        els.manualClassroomInput.value = preselectClassroomId;
      }
    } else if (!state.selectedCourse && courses.length > 0) {
      state.selectedCourse = courses[0];
      state.currentCourseName = courses[0].name;
    }

    renderCourseList();
    updateDefaultExportFilenames();
  } catch (err) {
    state.courses = [];
    els.loginPill.className = 'status-pill warn';
    els.loginPillText.textContent = '未检测到登录（点击前往登录）';
    els.courseList.innerHTML = `
      <div style="padding:16px;text-align:center;color:#b45309;font-size:12.5px;">
        ${escapeHtml(err.message)}<br/>
        <button class="btn btn-sm btn-primary" id="inlineLoginBtn" style="margin-top:8px;">打开长江雨课堂登录</button>
      </div>
    `;
    const btn = $('inlineLoginBtn');
    if (btn) {
      btn.addEventListener('click', () => {
        chrome.tabs.create({ url: `${state.origin}/v2/web/index` });
      });
    }
  }
}

async function handleScanCourseware() {
  if (state.busy) return;
  await refreshCapturedDecks();

  let targetOrigin = normalizeOrigin(els.originInput.value);
  let classroomId = state.selectedCourse?.classroomId || '';
  const manualVal = els.manualClassroomInput.value.trim();

  if (manualVal) {
    const parsed = parseClassroomFromInput(manualVal);
    if (parsed.origin) {
      targetOrigin = parsed.origin;
      els.originInput.value = targetOrigin;
    }
    if (parsed.classroomId) {
      classroomId = parsed.classroomId;
    }
  }

  if (!classroomId) {
    showToast('请先在左侧选择一门课程，或粘贴课程链接 / 课堂 ID', 'error');
    return;
  }

  setBusy(true);
  setProgress(true, '正在扫描课程全部课件（推送课件 / 课堂 PPT / 章节内容）...', 12);

  try {
    const { meta, decks } = await scanCourseware(
      targetOrigin,
      classroomId,
      {
        includeChapter: els.scanChapterCheck.checked,
        interceptedDecks: state.capturedDecks,
      },
      (msg) => setProgress(true, msg, 45)
    );

    state.decks = decks;
    state.selectedDeckIds = new Set(decks.map((d) => d.id));
    state.analyzedDecks = [];
    state.analyzedDeckCache.clear();
    state.failedSlides = [];
    state.dedupResult = null;
    state.manualKeepIds.clear();
    state.manualRemoveIds.clear();

    if (meta?.courseName && !meta.courseName.startsWith('课堂 ')) {
      state.currentCourseName = meta.courseName;
    } else if (state.selectedCourse?.classroomId === classroomId) {
      state.currentCourseName = state.selectedCourse.name;
    } else {
      state.currentCourseName = `课堂_${classroomId}`;
    }

    updateDefaultExportFilenames();
    renderDeckList();
    renderDedupTab();
    renderExportTab();
    switchTab('decks');

    if (decks.length === 0) {
      showToast('该课程暂未扫描到课件；可尝试在浏览器中打开某份 PPT 让插件实时捕获', 'error');
    } else {
      const totalSlides = decks.reduce((sum, d) => sum + d.slides.length, 0);
      showToast(`扫描完成！发现 ${decks.length} 份课件，共 ${totalSlides} 页`, 'success');
    }
  } catch (err) {
    showToast(`扫描失败：${err.message}`, 'error');
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

async function handleLoadCapturedOnly() {
  await refreshCapturedDecks();
  if (state.capturedDecks.length === 0) {
    showToast('暂无实时捕获记录。请先在长江雨课堂打开一份课件页面浏览，插件会自动捕获！', 'error');
    return;
  }
  state.decks = state.capturedDecks.map((c) => ({
    id: c.id,
    sourceKey: c.sourceKey,
    sourceType: 'captured',
    sourceLabel: '页面捕获',
    title: c.title || '页面捕获课件',
    createTime: c.capturedAt || Date.now(),
    slides: c.slides || [],
  }));
  state.selectedDeckIds = new Set(state.decks.map((d) => d.id));
  state.currentCourseName = '长江雨课堂_捕获课件';
  state.analyzedDecks = [];
  state.analyzedDeckCache.clear();
  state.failedSlides = [];
  state.dedupResult = null;
  state.manualKeepIds.clear();
  state.manualRemoveIds.clear();

  updateDefaultExportFilenames();
  renderDeckList();
  renderDedupTab();
  renderExportTab();
  switchTab('decks');
  showToast(`已载入 ${state.decks.length} 份页面实时捕获课件`, 'success');
}

/**
 * Allow user to import local slide image files to deduplicate & merge offline.
 */
async function handleLocalFilesSelected(files) {
  const imgFiles = Array.from(files || []).filter((f) => f.type.startsWith('image/'));
  if (imgFiles.length === 0) {
    showToast('请选择图片文件（JPG / PNG / WebP）', 'error');
    return;
  }

  // Group by parent folder if webkitRelativePath exists, or by filename prefix / single deck
  imgFiles.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const groups = new Map();
  for (const f of imgFiles) {
    const rel = f.webkitRelativePath || '';
    const folder = rel.includes('/') ? rel.split('/').slice(0, -1).join('_') : '本地导入课件';
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(f);
  }

  let idx = 0;
  const importedDecks = [];
  for (const [groupName, fileList] of groups.entries()) {
    idx += 1;
    const slides = [];
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      const bytes = new Uint8Array(await f.arrayBuffer());
      slides.push({
        slideId: `${i + 1}`,
        pageIndex: i + 1,
        originalOrder: i,
        url: `local://${groupName}/${i}_${f.name}`,
        localBytes: bytes,
      });
    }
    importedDecks.push({
      id: `local_${Date.now()}_${idx}`,
      sourceKey: `local:${groupName}:${idx}`,
      sourceType: 'local',
      sourceLabel: '本地导入',
      title: groupName,
      createTime: Date.now() + idx,
      slides,
    });
  }

  state.decks = [...state.decks, ...importedDecks];
  for (const d of importedDecks) state.selectedDeckIds.add(d.id);
  if (state.decks.length === importedDecks.length) {
    state.currentCourseName = importedDecks[0].title;
    updateDefaultExportFilenames();
  }
  renderDeckList();
  switchTab('decks');
  showToast(`已导入 ${importedDecks.length} 份本地课件，共 ${imgFiles.length} 张幻灯片`, 'success');
}

/* ===========================
 * 2. Deck List UI
 * =========================== */

function getVisibleDecks() {
  const q = state.deckSearch.trim().toLowerCase();
  return state.decks.filter((d) => {
    if (state.sourceFilter !== 'all' && d.sourceType !== state.sourceFilter) return false;
    if (q && !d.title.toLowerCase().includes(q)) return false;
    return true;
  });
}

function updateDeckSummary() {
  const selected = state.decks.filter((d) => state.selectedDeckIds.has(d.id));
  const pages = selected.reduce((s, d) => s + (d.slides?.length || 0), 0);
  els.deckSelectionSummary.textContent = `已选 ${selected.length} / ${state.decks.length} 份课件，共 ${pages} 页`;
  els.tabBadgeDecks.textContent = String(state.decks.length);
  els.fetchAndPreviewBtn.disabled = state.busy || selected.length === 0;
  els.fetchAndGoExportBtn.disabled = state.busy || selected.length === 0;
}

function renderDeckList() {
  updateDeckSummary();
  const visible = getVisibleDecks();

  if (state.decks.length === 0) {
    els.deckList.innerHTML = `
      <div class="empty-state">
        <h3>尚未扫描课件</h3>
        <p>请在左侧选择一门长江雨课堂课程，然后点击「扫描全部课件」。您也可以先在浏览器打开雨课堂课件页，插件会自动实时捕获页面课件。</p>
      </div>
    `;
    return;
  }

  if (visible.length === 0) {
    els.deckList.innerHTML = `
      <div class="empty-state">
        <h3>当前筛选条件下没有课件</h3>
        <p>请切换上方来源标签或清空搜索关键词。</p>
      </div>
    `;
    return;
  }

  const tagClassMap = {
    card: 'tag-card',
    lesson: 'tag-lesson',
    chapter: 'tag-chapter',
    captured: 'tag-captured',
    local: 'tag-local',
  };

  els.deckList.innerHTML = visible
    .map((deck) => {
      const realIdx = state.decks.findIndex((x) => x.id === deck.id);
      const checked = state.selectedDeckIds.has(deck.id);
      const tagCls = tagClassMap[deck.sourceType] || 'tag-local';
      const timeStr = deck.createTime ? formatTimestamp(deck.createTime) : '';
      const subParts = [];
      if (deck.chapterPath) subParts.push(deck.chapterPath);
      if (timeStr) subParts.push(`时间：${timeStr}`);
      return `
        <div class="deck-row ${checked ? '' : 'unchecked'}" data-id="${escapeHtml(deck.id)}">
          <input type="checkbox" class="deck-check" ${checked ? 'checked' : ''} />
          <div class="deck-index">${padNumber(realIdx + 1)}</div>
          <div class="deck-info">
            <div class="deck-title-row">
              <span class="source-tag ${tagCls}">${escapeHtml(deck.sourceLabel || '课件')}</span>
              <input type="text" class="deck-title-input" value="${escapeHtml(deck.title)}" title="点击可修改导出时的课件名称" />
            </div>
            ${subParts.length ? `<div class="deck-sub">${escapeHtml(subParts.join(' · '))}</div>` : ''}
          </div>
          <span class="deck-pages-badge">${deck.slides.length} 页</span>
          <div class="order-btns">
            <button class="icon-btn move-up-btn" title="上移（调整合并顺序）" ${realIdx === 0 ? 'disabled' : ''}>↑</button>
            <button class="icon-btn move-down-btn" title="下移（调整合并顺序）" ${realIdx === state.decks.length - 1 ? 'disabled' : ''}>↓</button>
          </div>
        </div>
      `;
    })
    .join('');

  els.deckList.querySelectorAll('.deck-row').forEach((row) => {
    const id = row.dataset.id;
    row.querySelector('.deck-check').addEventListener('change', (e) => {
      if (e.target.checked) state.selectedDeckIds.add(id);
      else state.selectedDeckIds.delete(id);
      row.classList.toggle('unchecked', !e.target.checked);
      updateDeckSummary();
      syncAnalyzedDecksOrder();
    });

    row.querySelector('.deck-title-input').addEventListener('change', (e) => {
      const d = state.decks.find((x) => x.id === id);
      if (d) {
        d.title = e.target.value.trim() || d.title;
        // Also update analyzed deck title if already fetched
        const cached = state.analyzedDeckCache.get(id);
        if (cached) cached.title = d.title;
        const ad = state.analyzedDecks.find((x) => x.id === id);
        if (ad) {
          ad.title = d.title;
          recomputeDedupAndRender();
        }
      }
    });

    row.querySelector('.move-up-btn').addEventListener('click', () => {
      const idx = state.decks.findIndex((x) => x.id === id);
      if (idx > 0) {
        [state.decks[idx - 1], state.decks[idx]] = [state.decks[idx], state.decks[idx - 1]];
        renderDeckList();
        syncAnalyzedDecksOrder(true);
      }
    });

    row.querySelector('.move-down-btn').addEventListener('click', () => {
      const idx = state.decks.findIndex((x) => x.id === id);
      if (idx >= 0 && idx < state.decks.length - 1) {
        [state.decks[idx], state.decks[idx + 1]] = [state.decks[idx + 1], state.decks[idx]];
        renderDeckList();
        syncAnalyzedDecksOrder(true);
      }
    });
  });
}

/**
 * Keep `state.analyzedDecks` strictly synchronized with the user's deck ordering & checkboxes
 * whenever decks have already been fetched, so ↑/↓/排序/勾选 immediately updates merged output!
 */
function syncAnalyzedDecksOrder(notifyReorder = false) {
  if (state.analyzedDeckCache.size === 0) return;
  const selectedDecks = state.decks.filter((d) => state.selectedDeckIds.has(d.id));
  const synced = [];
  let missingCount = 0;

  for (const d of selectedDecks) {
    const cached = state.analyzedDeckCache.get(d.id);
    if (cached) {
      cached.title = d.title;
      synced.push(cached);
    } else {
      missingCount += 1;
    }
  }

  state.analyzedDecks = synced;
  recomputeDedupAndRender();

  if (missingCount > 0) {
    showToast(`新增勾选了 ${missingCount} 份尚未拉取的课件，请点击「拉取图片并预览去重」更新`, 'info');
  } else if (notifyReorder && synced.length > 0) {
    showToast('课件顺序已实时同步到去重与合并预览', 'info');
  }
}

/* ===========================
 * 3. Fetch Images & Live Dedup
 * =========================== */

async function handleFetchAndAnalyze(targetTab = 'dedup') {
  if (state.busy) return;
  const selectedDecks = state.decks.filter((d) => state.selectedDeckIds.has(d.id));
  if (selectedDecks.length === 0) {
    showToast('请至少勾选一份课件', 'error');
    return;
  }

  setBusy(true);
  setProgress(true, '正在下载课件图片并提取视觉指纹...', 2);

  try {
    const qualityMode = els.qualityModeSelect.value;
    const { analyzedDecks, totalTasks, failed, failedSlides } = await fetchAndAnalyzeDecks(
      selectedDecks,
      state.mediaCache,
      { qualityMode, concurrency: 6 },
      ({ completed, total, currentDeck }) => {
        const pct = total > 0 ? (completed / total) * 95 : 100;
        setProgress(
          true,
          `正在拉取并分析图片 (${completed}/${total})：${currentDeck}`,
          pct
        );
      }
    );

    state.analyzedDecks = analyzedDecks;
    for (const ad of analyzedDecks) {
      state.analyzedDeckCache.set(ad.id, ad);
    }
    state.failedSlides = failedSlides || [];
    state.manualKeepIds.clear();
    state.manualRemoveIds.clear();

    setProgress(true, '正在执行智能序列对齐与重复页比对...', 98);
    recomputeDedupAndRender();
    switchTab(targetTab);

    const st = state.dedupResult.stats;
    if (failed > 0) {
      showToast(
        `分析完成，但有 ${failed}/${totalTasks} 页因网络波动加载失败！可在「去重预览」顶部点击「一键重试失败页面」补全。`,
        'error'
      );
    } else {
      showToast(
        `分析完成！共 ${st.rawTotalPages} 页 → 合并去重后 ${st.mergedKeptPages} 页（去除 ${st.mergedRemovedPages} 页重复）`,
        'success'
      );
    }
  } catch (err) {
    showToast(`拉取分析出错：${err.message}`, 'error');
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

function recomputeDedupAndRender() {
  if (!state.analyzedDecks || state.analyzedDecks.length === 0) {
    state.dedupResult = null;
    renderDedupTab();
    renderExportTab();
    return;
  }
  state.dedupResult = runDeduplication(state.analyzedDecks, getDedupOptions());
  renderDedupTab();
  renderExportTab();
  setBusy(state.busy);
}

function renderDedupTab() {
  const res = state.dedupResult;
  if (!res) {
    els.failedSlidesBanner.classList.remove('show');
    els.lowResWarnBanner.classList.remove('show');
    els.tabBadgeDedup.textContent = '未分析';
    els.statRawPages.textContent = '0';
    els.statDeckCount.textContent = '0 份课件';
    els.statMergedKept.textContent = '0';
    els.statRemoved.textContent = '0';
    els.statDedupRatio.textContent = '去重率 0%';
    els.statSeparatePages.textContent = '0';
    els.removedViewCount.textContent = '0';
    els.keptViewCount.textContent = '0';
    els.resetManualOverridesBtn.style.display = 'none';
    els.dedupBreakdownBar.innerHTML =
      '<span class="breakdown-pill">尚无分析数据，请先在「1. 课件列表」中拉取课件图片</span>';
    els.dedupContentContainer.innerHTML = `
      <div class="empty-state">
        <h3>尚未拉取课件图片</h3>
        <p>请先勾选需要下载的课件并点击「拉取图片并预览去重」，系统会为您对比每一页视觉相似度并展示详细的去重结果。</p>
      </div>
    `;
    return;
  }

  const st = res.stats;
  const pct = st.rawTotalPages > 0 ? ((st.mergedRemovedPages / st.rawTotalPages) * 100).toFixed(1) : '0.0';
  const sepModeMap = {
    intra: '各课件内部去重',
    sync: '与合并版同步去重',
    none: '保留原始全部页',
  };

  els.tabBadgeDedup.textContent = `去重 ${st.mergedRemovedPages} 页`;
  els.statRawPages.textContent = String(st.rawTotalPages);
  els.statDeckCount.textContent = `${st.totalDecks} 份课件`;
  els.statMergedKept.textContent = String(st.mergedKeptPages);
  els.statRemoved.textContent = String(st.mergedRemovedPages);
  els.statDedupRatio.textContent = `节省 ${pct}% 页数`;
  els.statSeparatePages.textContent = String(st.separateTotalPages);
  els.statSeparateModeNote.textContent = sepModeMap[els.separateDedupSelect.value] || '各课件内部去重';

  els.removedViewCount.textContent = String(res.removedItems.length);
  els.keptViewCount.textContent = String(res.mergedSlides.length);
  const hasManual = state.manualKeepIds.size > 0 || state.manualRemoveIds.size > 0;
  els.resetManualOverridesBtn.style.display = hasManual ? 'inline-flex' : 'none';

  // Show failed slides warning banner with 1-click retry so network hiccups never cause silent missing pages
  if (state.failedSlides && state.failedSlides.length > 0) {
    els.failedSlidesBanner.classList.add('show');
    els.failedSlidesTitle.textContent = `有 ${state.failedSlides.length} 页图片加载失败（已自动重试过一次），建议补全以免缺页`;
    const previewList = state.failedSlides
      .slice(0, 8)
      .map((f) => `「${f.deckTitle}」第 ${f.pageNumber} 页`)
      .join('、');
    const suffix = state.failedSlides.length > 8 ? ` 等共 ${state.failedSlides.length} 页` : '';
    els.failedSlidesBody.innerHTML =
      `失败页面：${escapeHtml(previewList)}${escapeHtml(suffix)}。<br/>` +
      `点击右侧<strong>「一键重试失败页面」</strong>仅重新下载失败页（已成功页面直接复用缓存，几秒完成）。`;
  } else {
    els.failedSlidesBanner.classList.remove('show');
  }

  // Show low-res mosaic warning & API diagnostic info if any deck has <400px slides
  const lowResDecks = state.analyzedDecks.filter((d) => d.resolutionMeta?.hasMosaic);
  if (lowResDecks.length > 0) {
    const totalLowRes = lowResDecks.reduce((s, d) => s + (d.resolutionMeta?.lowResCount || 0), 0);
    els.lowResWarnBanner.classList.add('show');
    els.lowResWarnTitle.textContent = `检测到 ${lowResDecks.length} 份课件含 ${totalLowRes} 页低清缩略图/马赛克（如 128×72）`;
    const names = lowResDecks.map((d) => `「${d.title}」(${d.resolutionMeta.lowResCount} 页低清)`).join('、');
    els.lowResWarnBody.innerHTML =
      `受影响课件：${escapeHtml(names)}。<br/>` +
      `原因：长江雨课堂服务端对部分「课件推送/预习课件」未逐页浏览或开启防泄密保护时，接口仅返回 512×288 封面与 128×72 缩略图。` +
      `插件已开启<strong>跨分辨率高清优先去重</strong>并自动剔除低清马赛克页（同内容优先保留 1280×720 课堂 PPT 高清版）。`;

    const diagLines = lowResDecks.map((d) => {
      const sample = d.resolutionMeta.sampleLowResSlide;
      return [
        `课件：${d.title}（来源：${d.sourceLabel}）`,
        `  实际下载分辨率范围：最小宽 ${d.resolutionMeta.minWidth}px ~ 最大宽 ${d.resolutionMeta.maxWidth}px`,
        `  样本低清页：第 ${sample?.pageNumber ?? '?'} 页 (${sample?.width}×${sample?.height})`,
        `  选用字段：${sample?.urlField || '未知'}${sample?.isThumbnailFallback ? ' [Thumbnail回退]' : ''}`,
        `  页面对象含URL字段：${(sample?.debugFields || []).join(', ') || '无'}`,
        `  样本URL：${sample?.url || ''}`,
      ].join('\n');
    });
    els.lowResDiagBox.textContent = diagLines.join('\n\n');
  } else {
    els.lowResWarnBanner.classList.remove('show');
  }

  els.dedupBreakdownBar.innerHTML = `
    <span class="breakdown-pill">完全相同：<strong>${st.exactCount}</strong> 页</span>
    <span class="breakdown-pill">跨课件视觉重复：<strong>${st.crossDeckCount}</strong> 页</span>
    <span class="breakdown-pill">课件内视觉重复：<strong>${st.intraDeckCount}</strong> 页</span>
    <span class="breakdown-pill">旧版原位更新：<strong>${st.revisionReplacedCount || 0}</strong> 页</span>
    <span class="breakdown-pill">低清/马赛克过滤与替换：<strong>${st.lowResCount}</strong> 页</span>
    <span class="breakdown-pill">动画增量前页：<strong>${st.animationCount}</strong> 页</span>
    <span class="breakdown-pill">空白页：<strong>${st.blankCount}</strong> 页</span>
    <span class="breakdown-pill">手动剔除：<strong>${st.manualRemovedCount}</strong> 页</span>
  `;

  if (state.dedupView === 'removed') {
    if (res.removedItems.length === 0) {
      els.dedupContentContainer.innerHTML = `
        <div class="empty-state">
          <h3>没有检测到重复页</h3>
          <p>当前去重阈值下所有页面均已保留。如果老师课件有微调或动画分页，可以适当调低左侧相似度阈值或开启「合并连续动画增量页」。</p>
        </div>
      `;
      return;
    }

    const html = res.removedItems
      .map((item) => {
        const rem = item.slide;
        const keep = item.matchedSlide;
        const simLabel = item.similarity > 0 ? `${(item.similarity * 100).toFixed(1)}% 相似` : item.reasonLabel;
        return `
          <div class="dup-pair">
            <div class="dup-side">
              ${
                keep
                  ? `<img class="thumb-img zoomable" src="${keep.thumbDataUrl}" data-caption="保留原页：${escapeHtml(keep.deckTitle)} 第 ${keep.pageNumber} 页" />
                     <div class="dup-meta">
                       <span class="dup-role role-keep">保留原页</span>
                       <div class="dup-deck-name" title="${escapeHtml(keep.deckTitle)}">${escapeHtml(keep.deckTitle)}</div>
                       <div class="dup-page-no">第 ${keep.pageNumber} 页 · ${keep.width}×${keep.height}</div>
                     </div>`
                  : `<div class="dup-meta">
                       <span class="dup-role role-keep">无对照页</span>
                       <div class="dup-page-no">${escapeHtml(item.reasonLabel)}</div>
                     </div>`
              }
            </div>
            <div class="dup-mid">
              <span class="sim-badge">${escapeHtml(simLabel)}</span>
              <span class="reason-text">${escapeHtml(item.reasonLabel)}</span>
              <button class="btn btn-sm btn-soft restore-slide-btn" data-uid="${escapeHtml(rem.uid)}">恢复保留</button>
            </div>
            <div class="dup-side">
              <img class="thumb-img zoomable" src="${rem.thumbDataUrl}" data-caption="已去除页：${escapeHtml(rem.deckTitle)} 第 ${rem.pageNumber} 页" />
              <div class="dup-meta">
                <span class="dup-role role-remove">已去除</span>
                <div class="dup-deck-name" title="${escapeHtml(rem.deckTitle)}">${escapeHtml(rem.deckTitle)}</div>
                <div class="dup-page-no">第 ${rem.pageNumber} 页 · ${rem.width}×${rem.height}</div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    els.dedupContentContainer.innerHTML = `<div class="dup-list">${html}</div>`;
    els.dedupContentContainer.querySelectorAll('.restore-slide-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = btn.dataset.uid;
        state.manualRemoveIds.delete(uid);
        state.manualKeepIds.add(uid);
        recomputeDedupAndRender();
      });
    });
  } else {
    // Kept slides gallery
    if (res.mergedSlides.length === 0) {
      els.dedupContentContainer.innerHTML = '<div class="empty-state"><h3>合并版当前没有保留页面</h3></div>';
      return;
    }

    const html = res.mergedSlides
      .map((s, idx) => `
        <div class="slide-tile">
          <div class="slide-tile-head">
            <span>合并第 <strong>${idx + 1}</strong> 页</span>
            <button class="btn btn-sm btn-danger-soft remove-slide-btn" data-uid="${escapeHtml(s.uid)}" style="padding:2px 6px;font-size:11px;">剔除</button>
          </div>
          <img class="zoomable" src="${s.thumbDataUrl}" data-caption="合并第 ${idx + 1} 页 · 来源：${escapeHtml(s.deckTitle)} 第 ${s.pageNumber} 页" />
          <div class="slide-tile-title" title="${escapeHtml(s.deckTitle)} 第 ${s.pageNumber} 页">
            ${escapeHtml(s.deckTitle)} · P${s.pageNumber}
          </div>
        </div>
      `)
      .join('');

    els.dedupContentContainer.innerHTML = `<div class="slide-grid">${html}</div>`;
    els.dedupContentContainer.querySelectorAll('.remove-slide-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = btn.dataset.uid;
        state.manualKeepIds.delete(uid);
        state.manualRemoveIds.add(uid);
        recomputeDedupAndRender();
      });
    });
  }

  // Bind lightbox preview on thumbnails
  els.dedupContentContainer.querySelectorAll('.zoomable').forEach((img) => {
    img.addEventListener('click', () => {
      openLightbox(img.src, img.dataset.caption);
    });
  });
}

/* ===========================
 * 4. Dual Export (Merged + Separate)
 * =========================== */

function updateDefaultExportFilenames() {
  const safeCourse = sanitizeFilename(state.currentCourseName, '长江雨课堂课程', 60);
  els.mergedFilenameInput.value = `${safeCourse}_合并去重完整版.pdf`;
  els.separateZipFilenameInput.value = `${safeCourse}_分开课件包.zip`;
}

function getExportableSeparateDecks() {
  const res = state.dedupResult;
  if (!res) return [];
  const skipMosaic = els.skipMosaicSeparateCheck.checked;
  return res.separateDecks.filter((d) => {
    if (d.slides.length === 0) return false;
    if (skipMosaic && d.lowResCount > 0 && d.lowResCount >= Math.ceil(d.slides.length * 0.5)) {
      return false;
    }
    return true;
  });
}

function renderExportTab() {
  const res = state.dedupResult;
  if (!res || res.stats.rawTotalPages === 0) {
    els.tabBadgeExport.textContent = '待就绪';
    els.exportHeroSummary.textContent = '请先完成课件拉取与去重分析，即可一键输出「合并完整版 PDF」与「分开课件」。';
    els.mergedMetaInfo.textContent = '待拉取课件图片后展示页数与书签目录信息';
    els.separateMetaInfo.textContent = '待拉取课件图片后展示各独立课件清单';
    els.separateDeckExportList.innerHTML = '';
    return;
  }

  const st = res.stats;
  const exportableSeparate = getExportableSeparateDecks();
  const skippedMosaicCount = res.separateDecks.filter((d) => d.slides.length > 0).length - exportableSeparate.length;

  els.tabBadgeExport.textContent = '可导出';
  els.exportHeroSummary.textContent =
    `已就绪：第一份「合并去重完整版 PDF」（共 ${st.mergedKeptPages} 页，已去除 ${st.mergedRemovedPages} 页重复/低清页） + 第二份「分开课件」（共 ${exportableSeparate.length} 份独立 PDF${skippedMosaicCount > 0 ? `，已跳过 ${skippedMosaicCount} 份低清马赛克课件` : ''}）。`;

  els.mergedMetaInfo.innerHTML = `
    <div>最终页数：<strong>${st.mergedKeptPages} 页</strong>（原始 ${st.rawTotalPages} 页，已去重/滤低清 ${st.mergedRemovedPages} 页）</div>
    <div>章节书签：<strong>${res.mergedBookmarks.length} 个</strong>（${els.addBookmarksCheck.checked ? '已开启目录跳转' : '已关闭'}）</div>
  `;

  const sepModeLabel = {
    intra: '各课件内部去重（每份保持独立完整）',
    sync: '与合并版同步去重',
    none: '保留各课件原始全部页面',
  }[els.separateDedupSelect.value];

  els.separateMetaInfo.innerHTML = `
    <div>将导出独立课件：<strong>${exportableSeparate.length} 份 PDF</strong>${skippedMosaicCount > 0 ? `（已自动跳过 ${skippedMosaicCount} 份马赛克课件）` : ''}</div>
    <div>去重方式：${sepModeLabel}</div>
  `;

  els.separateDeckExportList.innerHTML = res.separateDecks
    .map((deck, idx) => {
      const prefix = padNumber(idx + 1, Math.max(2, String(res.separateDecks.length).length));
      const disabled = deck.slides.length === 0 ? 'disabled' : '';
      const isMostlyMosaic = deck.lowResCount > 0 && deck.lowResCount >= Math.ceil(deck.slides.length * 0.5);
      const willSkip = isMostlyMosaic && els.skipMosaicSeparateCheck.checked;
      const resBadge = isMostlyMosaic
        ? `<span class="res-badge-mosaic" title="此份课件大部分页面为低清马赛克图">${willSkip ? '已跳过 · ' : ''}低清 ${deck.lowResCount}页</span>`
        : deck.resolutionMeta?.maxWidth
          ? `<span class="res-badge-hd">${deck.resolutionMeta.maxWidth}px</span>`
          : '';
      const countText =
        deck.removedCount > 0
          ? `${deck.keptCount} 页（去重 ${deck.removedCount}）`
          : `${deck.keptCount} 页`;
      return `
        <div class="sep-item" style="${willSkip ? 'opacity:0.55;' : ''}">
          <span class="sep-name" title="${escapeHtml(deck.title)}">${prefix}_${escapeHtml(deck.title)}.pdf</span>
          ${resBadge}
          <span class="sep-count">${countText}</span>
          <button class="btn btn-sm single-sep-dl-btn" data-deck-idx="${idx}" ${disabled}>下载</button>
        </div>
      `;
    })
    .join('');

  els.separateDeckExportList.querySelectorAll('.single-sep-dl-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.deckIdx);
      handleDownloadSingleSeparate(idx);
    });
  });
}

function triggerBrowserDownload(bytes, filename, mimeType) {
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}

function buildMergedPdfBytes() {
  const res = state.dedupResult;
  if (!res || res.mergedSlides.length === 0) {
    throw new Error('合并完整版有效页数为 0，无法生成 PDF');
  }
  return buildSlidesPdf(res.mergedSlides, {
    title: `${state.currentCourseName} - 合并去重完整版`,
    bookmarks: els.addBookmarksCheck.checked ? res.mergedBookmarks : [],
  });
}

function buildSeparatePdfEntries(onStep) {
  const nonEmpty = getExportableSeparateDecks();
  const padW = Math.max(2, String(nonEmpty.length).length);
  const usedNames = new Set();
  const entries = [];

  for (let i = 0; i < nonEmpty.length; i++) {
    const deck = nonEmpty[i];
    onStep?.(i + 1, nonEmpty.length, deck.title);
    const pdfBytes = buildSlidesPdf(deck.slides, { title: deck.title });
    const baseName = `${padNumber(i + 1, padW)}_${sanitizeFilename(deck.title, `课件_${i + 1}`, 70)}`;
    let filename = `${baseName}.pdf`;
    let dup = 2;
    while (usedNames.has(filename.toLowerCase())) {
      filename = `${baseName}_${dup++}.pdf`;
    }
    usedNames.add(filename.toLowerCase());
    entries.push({ filename, title: deck.title, bytes: pdfBytes, pages: deck.slides.length });
  }
  return entries;
}

function buildSummaryReportText(mergedFilename, separateEntries) {
  const st = state.dedupResult.stats;
  const lines = [
    `长江雨课堂课件导出与去重统计报告`,
    `====================================`,
    `课程名称：${state.currentCourseName}`,
    `导出时间：${new Date().toLocaleString('zh-CN')}`,
    `去重设置：${els.dedupEnabledCheck.checked ? `开启（视觉阈值 ${els.thresholdSlider.value}%）` : '关闭'}`,
    ``,
    `【统计概览】`,
    `- 选中课件数：${st.totalDecks} 份`,
    `- 原始总页数：${st.rawTotalPages} 页`,
    `- 合并完整版保留：${st.mergedKeptPages} 页`,
    `- 共去除重复/低清页：${st.mergedRemovedPages} 页（完全相同 ${st.exactCount} / 跨课件重复 ${st.crossDeckCount} / 课件内重复 ${st.intraDeckCount} / 旧版原位更新 ${st.revisionReplacedCount || 0} / 低清马赛克 ${st.lowResCount} / 动画前页 ${st.animationCount} / 空白页 ${st.blankCount} / 手动剔除 ${st.manualRemovedCount}）`,
    ``,
    `【第一份：合并完整版】`,
    `- ${mergedFilename}（${st.mergedKeptPages} 页）`,
    ``,
    `【第二份：分开课件（共 ${separateEntries.length} 份）】`,
    ...separateEntries.map((e) => `- 分开课件/${e.filename}（${e.pages} 页）`),
  ];
  return lines.join('\r\n');
}

async function handleSaveBothToFolder() {
  if (state.busy || !state.dedupResult) return;
  if (typeof window.showDirectoryPicker !== 'function') {
    showToast('当前浏览器不支持直接写入文件夹，已自动切换为浏览器双文件下载', 'info');
    return handleDownloadBothBrowser();
  }

  let rootDir;
  try {
    rootDir = await window.showDirectoryPicker({ mode: 'readwrite' });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    showToast(`打开文件夹失败：${err.message}`, 'error');
    return;
  }

  setBusy(true);
  setProgress(true, '正在生成第一份：合并去重完整版 PDF...', 15);

  try {
    const courseFolderName = sanitizeFilename(state.currentCourseName, '长江雨课堂课件', 60);
    const outDir = await rootDir.getDirectoryHandle(courseFolderName, { create: true });

    // 1. Write Merged PDF
    const mergedFilename = sanitizeFilename(
      els.mergedFilenameInput.value.replace(/\.pdf$/i, ''),
      `${courseFolderName}_合并去重完整版`,
      85
    ) + '.pdf';
    const mergedBytes = buildMergedPdfBytes();
    const mergedHandle = await outDir.getFileHandle(mergedFilename, { create: true });
    const mergedWritable = await mergedHandle.createWritable();
    await mergedWritable.write(mergedBytes);
    await mergedWritable.close();

    // 2. Write Separate PDFs into subfolder "分开课件"
    const sepDir = await outDir.getDirectoryHandle('分开课件', { create: true });
    const sepEntries = buildSeparatePdfEntries((cur, total, title) => {
      const pct = 25 + (cur / Math.max(1, total)) * 65;
      setProgress(true, `正在生成分开课件 PDF (${cur}/${total})：${title}`, pct);
    });

    for (let i = 0; i < sepEntries.length; i++) {
      const entry = sepEntries[i];
      const fh = await sepDir.getFileHandle(entry.filename, { create: true });
      const w = await fh.createWritable();
      await w.write(entry.bytes);
      await w.close();
    }

    // 3. Write summary report
    setProgress(true, '正在写入去重统计报告...', 96);
    const reportHandle = await outDir.getFileHandle('去重与导出清单.txt', { create: true });
    const reportWritable = await reportHandle.createWritable();
    await reportWritable.write(buildSummaryReportText(mergedFilename, sepEntries));
    await reportWritable.close();

    showToast(
      `保存成功！已在「${courseFolderName}」目录写入合并完整版 PDF（${formatBytes(mergedBytes.length)}）与 ${sepEntries.length} 份分开课件！`,
      'success'
    );
  } catch (err) {
    showToast(`写入文件夹失败：${err.message}`, 'error');
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

async function handleDownloadBothBrowser() {
  if (state.busy || !state.dedupResult) return;
  setBusy(true);
  setProgress(true, '正在生成合并完整版 PDF...', 20);

  try {
    const mergedFilename =
      sanitizeFilename(
        els.mergedFilenameInput.value.replace(/\.pdf$/i, ''),
        '课程课件_合并去重完整版',
        85
      ) + '.pdf';
    const mergedBytes = buildMergedPdfBytes();
    triggerBrowserDownload(mergedBytes, mergedFilename, 'application/pdf');

    const sepEntries = buildSeparatePdfEntries((cur, total, title) => {
      const pct = 30 + (cur / Math.max(1, total)) * 55;
      setProgress(true, `正在打包分开课件 (${cur}/${total})：${title}`, pct);
    });

    setProgress(true, '正在封装分开课件 ZIP 压缩包...', 92);
    const zipEntries = sepEntries.map((e) => ({ name: e.filename, data: e.bytes }));
    const reportBytes = new TextEncoder().encode(buildSummaryReportText(mergedFilename, sepEntries));
    zipEntries.push({ name: '去重与导出清单.txt', data: reportBytes });

    const zipBytes = buildZip(zipEntries);
    const zipFilename =
      sanitizeFilename(
        els.separateZipFilenameInput.value.replace(/\.zip$/i, ''),
        '课程课件_分开课件包',
        85
      ) + '.zip';

    // Brief pause so Chrome cleanly accepts both downloads
    await new Promise((r) => setTimeout(r, 350));
    triggerBrowserDownload(zipBytes, zipFilename, 'application/zip');

    showToast(
      `已触发双份下载：合并版 PDF（${formatBytes(mergedBytes.length)}）+ 分开课件 ZIP（${formatBytes(zipBytes.length)}）`,
      'success'
    );
  } catch (err) {
    showToast(`导出失败：${err.message}`, 'error');
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

function handleDownloadMergedOnly() {
  if (state.busy || !state.dedupResult) return;
  try {
    const filename =
      sanitizeFilename(
        els.mergedFilenameInput.value.replace(/\.pdf$/i, ''),
        '课程课件_合并去重完整版',
        85
      ) + '.pdf';
    const bytes = buildMergedPdfBytes();
    triggerBrowserDownload(bytes, filename, 'application/pdf');
    showToast(`已下载合并完整版 PDF（${formatBytes(bytes.length)}）`, 'success');
  } catch (err) {
    showToast(`导出失败：${err.message}`, 'error');
  }
}

function handleDownloadSeparateZipOnly() {
  if (state.busy || !state.dedupResult) return;
  setBusy(true);
  try {
    const sepEntries = buildSeparatePdfEntries((cur, total, title) => {
      setProgress(true, `正在打包分开课件 (${cur}/${total})：${title}`, (cur / Math.max(1, total)) * 85);
    });
    const zipBytes = buildZip(sepEntries.map((e) => ({ name: e.filename, data: e.bytes })));
    const zipFilename =
      sanitizeFilename(
        els.separateZipFilenameInput.value.replace(/\.zip$/i, ''),
        '课程课件_分开课件包',
        85
      ) + '.zip';
    triggerBrowserDownload(zipBytes, zipFilename, 'application/zip');
    showToast(`已下载分开课件 ZIP 包（含 ${sepEntries.length} 份 PDF，${formatBytes(zipBytes.length)}）`, 'success');
  } catch (err) {
    showToast(`打包失败：${err.message}`, 'error');
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

function handleDownloadSingleSeparate(deckIndex) {
  const deck = state.dedupResult?.separateDecks?.[deckIndex];
  if (!deck || deck.slides.length === 0) return;
  try {
    const padW = Math.max(2, String(state.dedupResult.separateDecks.length).length);
    const filename = `${padNumber(deckIndex + 1, padW)}_${sanitizeFilename(deck.title, '课件', 75)}.pdf`;
    const bytes = buildSlidesPdf(deck.slides, { title: deck.title });
    triggerBrowserDownload(bytes, filename, 'application/pdf');
    showToast(`已下载：${filename}（${formatBytes(bytes.length)}）`, 'success');
  } catch (err) {
    showToast(`生成失败：${err.message}`, 'error');
  }
}

/* ===========================
 * 5. Event Wiring & Bootstrap
 * =========================== */

function bindEvents() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Topbar
  els.refreshCoursesBtn.addEventListener('click', () => loadCourses());
  els.loginPill.addEventListener('click', () => {
    if (els.loginPill.classList.contains('warn')) {
      chrome.tabs.create({ url: `${normalizeOrigin(els.originInput.value)}/v2/web/index` });
    }
  });
  els.importLocalBtn.addEventListener('click', () => els.localFileInput.click());
  els.localFileInput.addEventListener('change', (e) => {
    handleLocalFilesSelected(e.target.files);
    e.target.value = '';
  });

  // Course search & scan
  els.courseSearchInput.addEventListener('input', renderCourseList);
  els.scanCoursewareBtn.addEventListener('click', handleScanCourseware);
  els.loadCapturedOnlyBtn.addEventListener('click', handleLoadCapturedOnly);

  // Dedup controls -> instant re-computation
  const onDedupSettingChange = () => {
    els.dedupControlsWrap.style.opacity = els.dedupEnabledCheck.checked ? '1' : '0.45';
    els.dedupControlsWrap.style.pointerEvents = els.dedupEnabledCheck.checked ? 'auto' : 'none';
    recomputeDedupAndRender();
  };

  els.dedupEnabledCheck.addEventListener('change', onDedupSettingChange);
  els.ignoreCornerCheck.addEventListener('change', onDedupSettingChange);
  els.foldAnimCheck.addEventListener('change', onDedupSettingChange);
  els.skipLowResCheck.addEventListener('change', onDedupSettingChange);
  els.skipBlankCheck.addEventListener('change', onDedupSettingChange);
  els.revisionPolicySelect.addEventListener('change', onDedupSettingChange);
  els.keepPolicySelect.addEventListener('change', onDedupSettingChange);
  els.separateDedupSelect.addEventListener('change', onDedupSettingChange);
  els.addBookmarksCheck.addEventListener('change', renderExportTab);
  els.skipMosaicSeparateCheck.addEventListener('change', renderExportTab);
  els.retryFailedSlidesBtn.addEventListener('click', () => handleFetchAndAnalyze('dedup'));
  els.toggleDiagBtn.addEventListener('click', () => {
    els.lowResDiagBox.classList.toggle('show');
  });

  els.thresholdSlider.addEventListener('input', () => {
    const val = Number(els.thresholdSlider.value).toFixed(1);
    els.thresholdVal.textContent = `${val}%`;
    document.querySelectorAll('.preset-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.threshold).toFixed(1) === val);
    });
    recomputeDedupAndRender();
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.dataset.threshold);
      els.thresholdSlider.value = String(val);
      els.thresholdVal.textContent = `${val.toFixed(1)}%`;
      document.querySelectorAll('.preset-btn').forEach((b) => b.classList.toggle('active', b === btn));
      recomputeDedupAndRender();
    });
  });

  // Deck list toolbar
  els.selectAllDecksBtn.addEventListener('click', () => {
    for (const d of getVisibleDecks()) state.selectedDeckIds.add(d.id);
    renderDeckList();
    syncAnalyzedDecksOrder();
  });

  els.unselectAllDecksBtn.addEventListener('click', () => {
    for (const d of getVisibleDecks()) state.selectedDeckIds.delete(d.id);
    renderDeckList();
    syncAnalyzedDecksOrder();
  });

  els.sortAscBtn.addEventListener('click', () => {
    state.decks.sort((a, b) => {
      const ta = a.createTime || 0;
      const tb = b.createTime || 0;
      if (ta !== tb) return ta - tb;
      const ga = a.sortGroup ?? 0;
      const gb = b.sortGroup ?? 0;
      if (ga !== gb) return ga - gb;
      const sa = a.sortSeq ?? 0;
      const sb = b.sortSeq ?? 0;
      if (sa !== sb) return sa - sb;
      return (a.subSeq ?? 0) - (b.subSeq ?? 0);
    });
    renderDeckList();
    syncAnalyzedDecksOrder(true);
  });

  els.sortDescBtn.addEventListener('click', () => {
    state.decks.sort((a, b) => {
      const ta = a.createTime || 0;
      const tb = b.createTime || 0;
      if (ta !== tb) return tb - ta;
      const ga = a.sortGroup ?? 0;
      const gb = b.sortGroup ?? 0;
      if (ga !== gb) return gb - ga;
      const sa = a.sortSeq ?? 0;
      const sb = b.sortSeq ?? 0;
      if (sa !== sb) return sb - sa;
      return (a.subSeq ?? 0) - (b.subSeq ?? 0);
    });
    renderDeckList();
    syncAnalyzedDecksOrder(true);
  });

  els.sortTitleBtn.addEventListener('click', () => {
    state.decks.sort((a, b) => {
      const cmp = (a.title || '').localeCompare(b.title || '', 'zh-CN', {
        numeric: true,
        sensitivity: 'base',
      });
      if (cmp !== 0) return cmp;
      const ta = a.createTime || 0;
      const tb = b.createTime || 0;
      if (ta !== tb) return ta - tb;
      return (a.subSeq ?? 0) - (b.subSeq ?? 0);
    });
    renderDeckList();
    syncAnalyzedDecksOrder(true);
  });

  document.querySelectorAll('[data-source]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.sourceFilter = chip.dataset.source;
      document.querySelectorAll('[data-source]').forEach((c) => c.classList.toggle('active', c === chip));
      renderDeckList();
    });
  });

  els.deckSearchInput.addEventListener('input', () => {
    state.deckSearch = els.deckSearchInput.value;
    renderDeckList();
  });

  els.fetchAndPreviewBtn.addEventListener('click', () => handleFetchAndAnalyze('dedup'));
  els.fetchAndGoExportBtn.addEventListener('click', () => handleFetchAndAnalyze('export'));

  // Dedup view toggle
  document.querySelectorAll('[data-dedup-view]').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.dedupView = chip.dataset.dedupView;
      document.querySelectorAll('[data-dedup-view]').forEach((c) => c.classList.toggle('active', c === chip));
      renderDedupTab();
    });
  });

  els.resetManualOverridesBtn.addEventListener('click', () => {
    state.manualKeepIds.clear();
    state.manualRemoveIds.clear();
    recomputeDedupAndRender();
    showToast('已重置所有手动调整', 'info');
  });

  els.gotoExportFromDedupBtn.addEventListener('click', () => switchTab('export'));

  // Export buttons
  els.saveBothToFolderBtn.addEventListener('click', handleSaveBothToFolder);
  els.downloadBothBrowserBtn.addEventListener('click', handleDownloadBothBrowser);
  els.downloadMergedOnlyBtn.addEventListener('click', handleDownloadMergedOnly);
  els.downloadSeparateZipBtn.addEventListener('click', handleDownloadSeparateZipOnly);

  // Lightbox
  els.lightboxCloseBtn.addEventListener('click', () => els.lightbox.classList.remove('show'));
  els.lightbox.addEventListener('click', (e) => {
    if (e.target === els.lightbox) els.lightbox.classList.remove('show');
  });

  // Listen for live captured deck updates from background worker
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'CAPTURED_DECKS_UPDATED') {
        refreshCapturedDecks();
      }
    });
  }
}

async function init() {
  bindEvents();
  const params = new URLSearchParams(location.search);
  const urlOrigin = params.get('origin');
  const urlClassroomId = params.get('classroomId');

  if (urlOrigin) {
    els.originInput.value = normalizeOrigin(urlOrigin);
  }

  await refreshCapturedDecks();
  await loadCourses(urlClassroomId || '');

  // If opened from a specific course page, auto-scan immediately!
  if (urlClassroomId && (state.selectedCourse?.classroomId === urlClassroomId || els.manualClassroomInput.value)) {
    handleScanCourseware();
  }
}

init();
