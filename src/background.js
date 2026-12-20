/**
 * Background Service Worker (Manifest V3).
 *
 * Manages:
 *  - Persisted cache of passively captured slide decks
 *  - Detecting active Yuketang tab context (origin & classroomId)
 *  - Opening / focusing the full Workspace page
 */

import { parseClassroomFromInput } from './lib/utils.js';

const STORAGE_KEY_CAPTURED = 'yktCapturedDecks';
const MAX_CAPTURED_DECKS = 60;

async function getCapturedDecks() {
  const res = await chrome.storage.local.get(STORAGE_KEY_CAPTURED);
  return Array.isArray(res[STORAGE_KEY_CAPTURED]) ? res[STORAGE_KEY_CAPTURED] : [];
}

async function saveCapturedDeck(deck) {
  if (!deck || !Array.isArray(deck.slides) || deck.slides.length === 0) return;
  const list = await getCapturedDecks();
  const idx = list.findIndex((item) => item.sourceKey === deck.sourceKey);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...deck, capturedAt: Date.now() };
  } else {
    list.unshift({ ...deck, capturedAt: Date.now() });
  }
  if (list.length > MAX_CAPTURED_DECKS) {
    list.length = MAX_CAPTURED_DECKS;
  }
  await chrome.storage.local.set({ [STORAGE_KEY_CAPTURED]: list });

  // Notify any open workspace tabs
  chrome.runtime
    .sendMessage({ type: 'CAPTURED_DECKS_UPDATED', count: list.length })
    .catch(() => {});
}

async function detectYuketangContext() {
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.url && /yuketang\.cn/i.test(activeTab.url)) {
      const parsed = parseClassroomFromInput(activeTab.url);
      return {
        found: true,
        origin: parsed.origin || 'https://changjiang.yuketang.cn',
        classroomId: parsed.classroomId || '',
        lessonId: parsed.lessonId || '',
        tabTitle: activeTab.title || '',
        tabUrl: activeTab.url,
      };
    }

    const yktTabs = await chrome.tabs.query({ url: 'https://*.yuketang.cn/*' });
    if (yktTabs.length > 0) {
      // Prefer changjiang.yuketang.cn tab if multiple exist
      const preferred =
        yktTabs.find((t) => /changjiang\.yuketang\.cn/i.test(t.url || '')) || yktTabs[0];
      const parsed = parseClassroomFromInput(preferred.url || '');
      return {
        found: true,
        origin: parsed.origin || 'https://changjiang.yuketang.cn',
        classroomId: parsed.classroomId || '',
        lessonId: parsed.lessonId || '',
        tabTitle: preferred.title || '',
        tabUrl: preferred.url || '',
      };
    }
  } catch {
    // Fallback below
  }
  return {
    found: false,
    origin: 'https://changjiang.yuketang.cn',
    classroomId: '',
    lessonId: '',
    tabTitle: '',
    tabUrl: '',
  };
}

async function openWorkspaceTab({ origin, pageUrl, classroomId } = {}) {
  let finalOrigin = origin || '';
  let finalClassroomId = classroomId || '';

  if (pageUrl) {
    const parsed = parseClassroomFromInput(pageUrl);
    if (!finalOrigin && parsed.origin) finalOrigin = parsed.origin;
    if (!finalClassroomId && parsed.classroomId) finalClassroomId = parsed.classroomId;
  }

  if (!finalOrigin) {
    const ctx = await detectYuketangContext();
    finalOrigin = ctx.origin || 'https://changjiang.yuketang.cn';
    if (!finalClassroomId && ctx.classroomId) finalClassroomId = ctx.classroomId;
  }

  const baseUrl = chrome.runtime.getURL('src/workspace.html');
  const params = new URLSearchParams();
  if (finalOrigin) params.set('origin', finalOrigin);
  if (finalClassroomId) params.set('classroomId', finalClassroomId);
  const targetUrl = params.toString() ? `${baseUrl}?${params.toString()}` : baseUrl;

  const existingTabs = await chrome.tabs.query({ url: `${baseUrl}*` });
  if (existingTabs.length > 0) {
    const tab = existingTabs[0];
    await chrome.tabs.update(tab.id, { active: true, url: targetUrl });
    if (tab.windowId !== undefined) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return tab;
  }

  return chrome.tabs.create({ url: targetUrl });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'CAPTURED_DECK') {
    saveCapturedDeck(msg.deck)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'GET_CAPTURED_DECKS') {
    getCapturedDecks()
      .then((decks) => sendResponse({ ok: true, decks }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'CLEAR_CAPTURED_DECKS') {
    chrome.storage.local
      .set({ [STORAGE_KEY_CAPTURED]: [] })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'GET_ACTIVE_YKT_CONTEXT') {
    detectYuketangContext()
      .then((context) => sendResponse({ ok: true, context }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'OPEN_WORKSPACE') {
    openWorkspaceTab(msg)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});
