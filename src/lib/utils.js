/**
 * Common utilities shared across workspace, API scanner, and export modules.
 */

export function sanitizeFilename(name, fallback = '未命名课件', maxLen = 90) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

export function padNumber(n, width = 2) {
  return String(n).padStart(width, '0');
}

export function formatTimestamp(ts) {
  if (!ts) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = d.getFullYear();
  const mm = padNumber(d.getMonth() + 1);
  const dd = padNumber(d.getDate());
  const hh = padNumber(d.getHours());
  const mi = padNumber(d.getMinutes());
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function normalizeOrigin(input) {
  const raw = String(input || '').trim();
  if (!raw) return 'https://changjiang.yuketang.cn';
  try {
    const u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    return u.origin;
  } catch {
    return 'https://changjiang.yuketang.cn';
  }
}

/**
 * Strip temporary signed query strings (OSS / Qiniu tokens) for canonical URL comparison.
 */
export function canonicalImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('data:') || url.startsWith('blob:')) return '';
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url.split('?')[0];
  }
}

/**
 * Extract origin & classroomId (or lessonId) from any Yuketang URL or numeric string.
 */
export function parseClassroomFromInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return { origin: null, classroomId: null, lessonId: null };
  if (/^\d{4,}$/.test(raw)) {
    return { origin: null, classroomId: raw, lessonId: null };
  }
  try {
    const u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const path = u.pathname;
    const params = u.searchParams;

    let classroomId =
      params.get('classroom_id') ||
      params.get('classroomId') ||
      params.get('cid') ||
      null;
    let lessonId = params.get('lesson_id') || params.get('lessonId') || null;

    // Match common Yuketang frontend paths:
    // /v2/web/studentLog/12345678
    // /v2/web/studentCards/12345678/9999
    // /v2/web/courseware/12345678/...
    // /pro/lms/<sign>/<classroom_id>/studycontent
    const patterns = [
      /\/v2\/web\/studentLog\/(\d+)/i,
      /\/v2\/web\/studentCards\/(\d+)/i,
      /\/v2\/web\/classrooms?\/(\d+)/i,
      /\/pro\/lms\/[^/]+\/(\d+)/i,
      /\/c27\/[^/]+\/(\d+)/i,
      /classroom[_-]?id[=/](\d+)/i,
    ];
    for (const re of patterns) {
      if (classroomId) break;
      const m = path.match(re) || raw.match(re);
      if (m) classroomId = m[1];
    }

    if (!lessonId) {
      const lm =
        path.match(/\/lesson\/fullscreen\/v\d+\/(\d+)/i) ||
        path.match(/\/lesson\/(\d+)/i) ||
        raw.match(/lesson[_-]?id[=/](\d+)/i);
      if (lm) lessonId = lm[1];
    }

    return {
      origin: u.hostname.endsWith('yuketang.cn') ? u.origin : null,
      classroomId,
      lessonId,
    };
  } catch {
    return { origin: null, classroomId: null, lessonId: null };
  }
}

/**
 * Run async tasks over an array with bounded concurrency.
 */
export async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const runners = [];
  for (let i = 0; i < limit; i++) {
    runners.push(next());
  }
  await Promise.all(runners);
  return results;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
