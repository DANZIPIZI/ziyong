/**
 * Changjiang Yuketang (长江雨课堂) multi-source courseware API scanner.
 *
 * Supports:
 * 1. Course list: /v2/api/web/courses/list
 * 2. Student logs - Pushed Courseware (type=2): /v2/api/web/logs/learn/{id} -> /v2/api/web/cards/detlist/{cwId}
 * 3. Student logs - Live/Recorded Classroom PPT (type=14):
 *    - /api/v3/classroom-report/student/lesson-info + /api/v3/classroom-report/student/ppt
 *    - /api/v3/lesson-summary/student + /api/v3/lesson-summary/student/presentation
 *    - /api/v3/lesson/presentation/fetch
 *    - /v2/api/web/lessonafter/{lessonId}/presentation_list + presentation_detail
 * 4. Learning Content Chapter Tree (/mooc-api/v1/lms/learn/course/chapter -> leaf_info)
 * 5. Merging passively intercepted page payloads from page-interceptor.js
 */

import { normalizeOrigin, runWithConcurrency, sleep } from './utils.js';

const IMAGE_URL_RE = /\.(jpe?g|png|webp|bmp)(\?|$)/i;
const IMAGE_HOST_HINT_RE =
  /(yuketang\.cn|xuetangx\.com|aliyuncs\.com|qiniucdn\.com|qbox\.me|myqcloud\.com|oss-cn)/i;

function isLikelyImageUrl(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!/^https?:\/\//i.test(s)) return false;
  if (IMAGE_URL_RE.test(s)) return true;
  if (IMAGE_HOST_HINT_RE.test(s) && /\/(cover|slide|img|image|ppt|thumb|pic|page)/i.test(s)) {
    return true;
  }
  return false;
}

/**
 * Collect ALL candidate image URLs from a single Yuketang slide object, ordered from
 * highest-resolution fields first to low-resolution Thumbnail last.
 */
export function extractCandidateUrlsFromSlide(slide) {
  if (!slide || typeof slide !== 'object') return [];
  if (typeof slide === 'string' && isLikelyImageUrl(slide)) {
    return [{ url: slide.trim(), field: 'string', isThumbnail: false }];
  }

  const candidates = [];
  const seen = new Set();

  function addCandidate(val, field, isThumbnail = false) {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!/^https?:\/\//i.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ url: trimmed, field, isThumbnail });
  }

  // 1. Explicit original / alternate high-res fields first (Yuketang sometimes puts HD in CoverAlt!)
  const hdKeys = [
    'CoverAlt',
    'coverAlt',
    'Original',
    'original',
    'OriginCover',
    'originCover',
    'HighCover',
    'highCover',
    'BigCover',
    'bigCover',
    'Cover',
    'cover',
    'Image',
    'image',
    'imgUrl',
    'img_url',
    'imageUrl',
    'image_url',
    'url',
    'Url',
    'src',
    'pic',
  ];

  for (const key of hdKeys) {
    addCandidate(slide[key], key, false);
  }

  // 2. Background.Data (used by newer Yuketang cards/detlist responses)
  if (slide.Background && typeof slide.Background === 'object') {
    addCandidate(slide.Background.Data || slide.Background.URL || slide.Background.url, 'Background.Data', false);
  }
  if (slide.background && typeof slide.background === 'object') {
    addCandidate(slide.background.data || slide.background.url, 'background.data', false);
  }

  // 3. Embedded images array (only when no main slide cover exists)
  if (candidates.length === 0 && Array.isArray(slide.images)) {
    for (let i = 0; i < slide.images.length; i++) {
      const img = slide.images[i];
      if (typeof img === 'string') {
        addCandidate(img, `images[${i}]`, false);
      } else if (img && typeof img === 'object') {
        for (const sub of extractCandidateUrlsFromSlide(img)) {
          addCandidate(sub.url, `images[${i}].${sub.field}`, sub.isThumbnail);
        }
      }
    }
  }

  // Note: Do NOT extract URLs from slide.Shapes!
  // In Yuketang cards/detlist, Shapes[] are individual PPT sub-elements (logos, formula strips,
  // narrow header bars like 1142x105), NOT full slide covers.

  // 4. Low-resolution Thumbnail strictly as last fallback (explicitly tagged!)
  addCandidate(slide.Thumbnail, 'Thumbnail', true);
  addCandidate(slide.thumbnail, 'thumbnail', true);
  addCandidate(slide.Thumb, 'Thumb', true);
  addCandidate(slide.thumb, 'thumb', true);

  return candidates;
}

/**
 * Pick the highest quality slide image URL from a single Yuketang slide object.
 */
export function extractImageUrlFromSlide(slide) {
  const candidates = extractCandidateUrlsFromSlide(slide);
  return candidates.length > 0 ? candidates[0].url : null;
}

/**
 * Normalize a raw array of Yuketang slide objects into clean slide descriptors.
 */
export function normalizeSlideArray(rawSlides, deckWidth = 0, deckHeight = 0) {
  if (!Array.isArray(rawSlides)) return [];
  const normalized = [];

  for (let i = 0; i < rawSlides.length; i++) {
    const s = rawSlides[i];
    const candidates = extractCandidateUrlsFromSlide(s);
    if (candidates.length === 0) continue;

    const index =
      typeof s?.PageIndex === 'number'
        ? s.PageIndex
        : typeof s?.Index === 'number'
          ? s.Index
          : typeof s?.index === 'number'
            ? s.index
            : typeof s?.Page === 'number'
              ? s.Page
              : typeof s?.page === 'number'
                ? s.page
                : i + 1;

    const width = Number(s?.Width || s?.width || deckWidth || 0);
    const height = Number(s?.Height || s?.height || deckHeight || 0);
    const hasProblem = Boolean(s?.Problem || s?.problem || s?.ProblemID || s?.problem_id);

    // Collect concise diagnostic key list on first 2 slides so user can inspect low-res API causes
    const debugFields =
      i < 2 && s && typeof s === 'object'
        ? Object.keys(s).filter((k) => {
            const v = s[k];
            return typeof v === 'string' && /^https?:\/\//i.test(v);
          })
        : undefined;

    normalized.push({
      slideId: String(s?.ID || s?.id || s?.SlideID || s?.slide_id || s?.slideId || `${i + 1}`),
      pageIndex: index,
      originalOrder: i,
      url: candidates[0].url,
      urlField: candidates[0].field,
      isThumbnailFallback: candidates[0].isThumbnail,
      candidateUrls: candidates.map((c) => c.url),
      debugFields,
      width,
      height,
      hasProblem,
    });
  }

  // Sort by numeric pageIndex if all indices are distinct positive numbers and out of order
  if (normalized.length > 1) {
    const uniqueIdx = new Set(normalized.map((s) => s.pageIndex));
    if (uniqueIdx.size === normalized.length) {
      normalized.sort((a, b) => a.pageIndex - b.pageIndex);
    }
  }

  return normalized;
}

/**
 * Extract slides array + metadata from arbitrary Yuketang API JSON payloads
 * (cards/detlist, classroom-report/student/ppt, lesson-summary/presentation, presentation/fetch, etc.).
 */
export function extractSlidesFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return { title: '', slides: [], width: 0, height: 0 };

  const root = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const title =
    root.Title ||
    root.title ||
    root.Name ||
    root.name ||
    root.presentationName ||
    root.presentation_name ||
    '';

  const width = Number(root.Width || root.width || 0);
  const height = Number(root.Height || root.height || 0);

  const candidateArrays = [
    root.Slides,
    root.slides,
    root.slideList,
    root.slide_list,
    root.SlideList,
    root.list,
    root.pages,
    root.Pages,
    root.presentation?.Slides,
    root.presentation?.slides,
    root.ppt?.Slides,
    root.ppt?.slides,
    root.content_info?.slides,
    root.content_info?.Slides,
  ];

  for (const arr of candidateArrays) {
    if (Array.isArray(arr) && arr.length > 0) {
      const slides = normalizeSlideArray(arr, width, height);
      if (slides.length > 0) {
        return { title: String(title || ''), slides, width, height };
      }
    }
  }

  return { title: String(title || ''), slides: [], width, height };
}

/**
 * Read csrftoken cookie for the given Yuketang origin (when running inside extension context).
 */
async function getCsrfToken(origin) {
  try {
    if (typeof chrome !== 'undefined' && chrome.cookies?.get) {
      const c = await chrome.cookies.get({ url: origin, name: 'csrftoken' });
      if (c?.value) return c.value;
    }
  } catch {
    // Ignore if unavailable (e.g. unit test environment)
  }
  return '';
}

/**
 * Authenticated JSON GET helper for Yuketang APIs.
 */
async function yktFetchJson(origin, path, options = {}) {
  const { classroomId, extraHeaders = {}, fetcher = fetch } = options;
  const csrf = options.csrfToken ?? (await getCsrfToken(origin));
  const url = path.startsWith('http') ? path : `${origin}${path}`;

  const headers = {
    Accept: 'application/json, text/plain, */*',
    xtbz: 'ykt',
    ...extraHeaders,
  };
  if (csrf) {
    headers['X-CSRFToken'] = csrf;
  }
  if (classroomId) {
    headers['classroom-id'] = String(classroomId);
  }

  const resp = await fetcher(url, {
    method: 'GET',
    credentials: 'include',
    headers,
  });

  if (!resp.ok) {
    const err = new Error(`HTTP ${resp.status} for ${path}`);
    err.status = resp.status;
    throw err;
  }

  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error(`Non-JSON response from ${path} (可能未登录或会话过期)`);
    err.isAuthError = text.includes('login') || text.includes('<!DOCTYPE');
    throw err;
  }
}

/**
 * Fetch enrolled courses list from Yuketang.
 */
export async function fetchCourses(originInput, options = {}) {
  const origin = normalizeOrigin(originInput);
  const csrfToken = await getCsrfToken(origin);
  const fetchOpts = { ...options, csrfToken };

  const seen = new Map();
  let authFailed = false;

  // identity=2: 我听的课 (student); identity=1: 我教的课 (teacher/TA)
  for (const identity of [2, 1]) {
    try {
      const json = await yktFetchJson(
        origin,
        `/v2/api/web/courses/list?identity=${identity}`,
        fetchOpts
      );
      if (json?.errcode === 50000 || json?.errcode === 401 || json?.code === 401) {
        authFailed = true;
        continue;
      }
      const list = json?.data?.list || json?.data?.courses || [];
      if (!Array.isArray(list)) continue;

      for (const item of list) {
        const cid = String(item.classroom_id || item.classroomId || item.id || '');
        if (!cid || seen.has(cid)) continue;

        const courseName =
          item.course?.name || item.course_name || item.name || `课程 ${cid}`;
        const className = item.name && item.name !== courseName ? item.name : '';
        const teacherName =
          item.teacher?.name ||
          item.course?.teacher?.name ||
          item.teacher_name ||
          '';

        seen.set(cid, {
          classroomId: cid,
          courseId: String(item.course?.id || item.course_id || ''),
          name: courseName,
          className,
          teacherName,
          term: item.term || item.semester || '',
          cover: item.course?.cover || item.cover || '',
          sign: item.course_sign || item.sign || '',
          identity,
        });
      }
    } catch (err) {
      if (err.status === 401 || err.status === 403 || err.isAuthError) {
        authFailed = true;
      }
      if (identity === 2 && seen.size === 0 && authFailed) {
        throw new Error('未检测到长江雨课堂登录状态，请先在浏览器打开并登录 changjiang.yuketang.cn');
      }
    }
  }

  if (seen.size === 0 && authFailed) {
    throw new Error('未检测到长江雨课堂登录状态，请先在浏览器打开并登录 changjiang.yuketang.cn');
  }

  return Array.from(seen.values());
}

/**
 * Fetch detailed metadata for a single classroom (course_id, course_sign, uv_id, name).
 */
export async function fetchClassroomMeta(originInput, classroomId, options = {}) {
  const origin = normalizeOrigin(originInput);
  try {
    const json = await yktFetchJson(
      origin,
      `/v2/api/web/classrooms/${classroomId}?role=5`,
      { ...options, classroomId }
    );
    const d = json?.data || {};
    return {
      classroomId: String(classroomId),
      courseId: String(d.course_id || d.course?.id || ''),
      courseName: d.course_name || d.course?.name || d.name || `课堂 ${classroomId}`,
      className: d.name || '',
      courseSign: d.course_sign || d.sign || '',
      uvId: String(d.uv_id || d.university_id || ''),
      freeSkuId: String(d.free_sku_id || ''),
    };
  } catch {
    return {
      classroomId: String(classroomId),
      courseId: '',
      courseName: `课堂 ${classroomId}`,
      className: '',
      courseSign: '',
      uvId: '',
      freeSkuId: '',
    };
  }
}

/**
 * Fetch ALL paginated learning log activities for a classroom.
 */
async function fetchAllLearningLogs(origin, classroomId, fetchOpts, onProgress) {
  const all = [];
  const seenKeys = new Set();
  const pageSize = 200;

  for (let page = 0; page < 40; page++) {
    onProgress?.(`正在读取教学日志（第 ${page + 1} 页）...`);
    let json;
    try {
      json = await yktFetchJson(
        origin,
        `/v2/api/web/logs/learn/${classroomId}?actype=-1&page=${page}&offset=${pageSize}&sort=-1`,
        fetchOpts
      );
    } catch {
      break;
    }

    const activities = json?.data?.activities || json?.data?.list || [];
    if (!Array.isArray(activities) || activities.length === 0) break;

    let addedThisPage = 0;
    for (const act of activities) {
      const key = `${act.type ?? ''}_${act.courseware_id ?? ''}_${act.id ?? ''}_${act.create_time ?? ''}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        all.push(act);
        addedThisPage += 1;
      }
    }

    // Stop if server ignored pagination or we got fewer than a full page
    if (addedThisPage === 0 || activities.length < 20) break;
    if (json?.data?.has_more === false) break;
  }

  return all;
}

/**
 * Fetch slides for a pushed courseware card (type=2) via cards/detlist.
 */
async function fetchCardCoursewareSlides(origin, classroomId, coursewareId, fetchOpts) {
  const json = await yktFetchJson(
    origin,
    `/v2/api/web/cards/detlist/${coursewareId}?classroom_id=${classroomId}`,
    fetchOpts
  );
  return extractSlidesFromPayload(json);
}

/**
 * Fetch presentations & slides for a classroom live/recorded lesson (type=14)
 * using multiple API version fallbacks.
 */
async function fetchLessonPresentations(origin, classroomId, lessonId, baseTitle, fetchOpts) {
  const decks = [];
  const seenPid = new Set();

  // Helper to fetch slides for a presentationId across candidate endpoints
  async function fetchSlidesForPresentation(pid, pTitle) {
    const endpoints = [
      `/api/v3/classroom-report/student/ppt?lesson_id=${lessonId}&presentation_id=${pid}`,
      `/api/v3/classroom-report/student/ppt?lesson_id=${lessonId}&presentationId=${pid}`,
      `/api/v3/lesson-summary/student/presentation?presentation_id=${pid}&lesson_id=${lessonId}`,
      `/api/v3/lesson/presentation/fetch?presentation_id=${pid}`,
      `/v2/api/web/lessonafter/presentation_detail?lesson_id=${lessonId}&presentation_id=${pid}&classroom_id=${classroomId}`,
    ];

    for (const ep of endpoints) {
      try {
        const json = await yktFetchJson(origin, ep, {
          ...fetchOpts,
          extraHeaders: {
            ...(fetchOpts.extraHeaders || {}),
            'lesson-id': String(lessonId),
          },
        });
        const extracted = extractSlidesFromPayload(json);
        if (extracted.slides.length > 0) {
          return {
            title: extracted.title || pTitle || baseTitle,
            slides: extracted.slides,
          };
        }
      } catch {
        // Try next fallback endpoint
      }
    }
    return null;
  }

  // Collect presentation candidates from all known lesson-info endpoints
  const presentationCandidates = [];

  // Strategy 1: /api/v3/classroom-report/student/lesson-info
  try {
    const info = await yktFetchJson(
      origin,
      `/api/v3/classroom-report/student/lesson-info?lesson_id=${lessonId}`,
      fetchOpts
    );
    const d = info?.data || {};
    const rawList =
      d.presentationIds ||
      d.presentation_ids ||
      d.presentations ||
      d.presentationList ||
      [];
    if (Array.isArray(rawList)) {
      for (const item of rawList) {
        if (typeof item === 'string' || typeof item === 'number') {
          presentationCandidates.push({ id: String(item), title: '' });
        } else if (item && typeof item === 'object') {
          const id = String(item.presentationId || item.presentation_id || item.id || '');
          if (id) {
            presentationCandidates.push({
              id,
              title: item.title || item.name || item.presentationName || '',
            });
          }
        }
      }
    }
    // Some versions embed slides directly in lesson-info
    const direct = extractSlidesFromPayload(info);
    if (direct.slides.length > 0 && presentationCandidates.length === 0) {
      decks.push({
        sourceKey: `lesson:${lessonId}:direct`,
        title: direct.title || baseTitle,
        slides: direct.slides,
      });
    }
  } catch {
    // Fallback below
  }

  // Strategy 2: /api/v3/lesson-summary/student
  if (presentationCandidates.length === 0 && decks.length === 0) {
    try {
      const summary = await yktFetchJson(
        origin,
        `/api/v3/lesson-summary/student?lesson_id=${lessonId}`,
        fetchOpts
      );
      const list = summary?.data?.presentations || summary?.data?.presentationList || [];
      if (Array.isArray(list)) {
        for (const item of list) {
          const id = String(item.presentationId || item.presentation_id || item.id || '');
          if (id) {
            presentationCandidates.push({
              id,
              title: item.title || item.name || '',
            });
          }
        }
      }
    } catch {
      // Fallback below
    }
  }

  // Strategy 3: /v2/api/web/lessonafter/{lessonId}/presentation_list
  if (presentationCandidates.length === 0 && decks.length === 0) {
    try {
      const legacy = await yktFetchJson(
        origin,
        `/v2/api/web/lessonafter/${lessonId}/presentation_list?classroom_id=${classroomId}`,
        fetchOpts
      );
      const list = legacy?.data?.presentations || legacy?.data?.list || legacy?.data || [];
      if (Array.isArray(list)) {
        for (const item of list) {
          const id = String(item.presentation_id || item.id || '');
          if (id) {
            presentationCandidates.push({
              id,
              title: item.title || item.name || '',
            });
          }
        }
      }
    } catch {
      // No presentations available for this lesson
    }
  }

  // Deduplicate candidate IDs and fetch slides
  let idx = 0;
  for (const cand of presentationCandidates) {
    if (!cand.id || seenPid.has(cand.id)) continue;
    seenPid.add(cand.id);
    idx += 1;

    const fetched = await fetchSlidesForPresentation(cand.id, cand.title);
    if (fetched && fetched.slides.length > 0) {
      const multiSuffix =
        presentationCandidates.length > 1
          ? cand.title && cand.title !== baseTitle
            ? ` - ${cand.title}`
            : ` (PPT ${idx})`
          : '';
      const displayTitle =
        fetched.title && fetched.title !== baseTitle && !baseTitle
          ? fetched.title
          : `${baseTitle || fetched.title || `课堂 ${lessonId}`}${multiSuffix}`;

      decks.push({
        sourceKey: `lesson:${lessonId}:ppt:${cand.id}`,
        title: displayTitle,
        slides: fetched.slides,
      });
    }
  }

  return decks;
}

/**
 * Recursively flatten Yuketang MOOC chapter tree leaves.
 */
function collectChapterLeaves(chapters, parentPath = '') {
  const leaves = [];
  if (!Array.isArray(chapters)) return leaves;

  for (const node of chapters) {
    if (!node || typeof node !== 'object') continue;
    const nodeName = node.name || node.title || '';
    const fullPath = parentPath ? `${parentPath} / ${nodeName}` : nodeName;

    const children = node.section_leaf_list || node.leaf_list || node.children || [];
    if (Array.isArray(children) && children.length > 0) {
      for (const child of children) {
        if (child.section_leaf_list || child.leaf_list || child.children) {
          leaves.push(...collectChapterLeaves([child], fullPath));
        } else {
          leaves.push({
            leafId: String(child.id || child.leaf_id || ''),
            leafType: Number(child.leaf_type ?? -1),
            name: child.name || child.title || nodeName || '章节课件',
            chapterPath: fullPath,
            isLocked: Boolean(child.is_locked),
          });
        }
      }
    } else if (node.id && node.leaf_type !== undefined) {
      leaves.push({
        leafId: String(node.id),
        leafType: Number(node.leaf_type),
        name: nodeName || '章节课件',
        chapterPath: parentPath,
        isLocked: Boolean(node.is_locked),
      });
    }
  }

  return leaves;
}

/**
 * Scan MOOC chapter tree for slide-based courseware, graphic courseware, or classroom leaves.
 */
async function scanChapterCourseware(origin, classroomId, meta, fetchOpts, onProgress) {
  const decks = [];
  if (!meta.courseId || !meta.courseSign) return decks;

  onProgress?.('正在读取「学习内容」章节目录...');
  let chapterJson;
  try {
    const qs = new URLSearchParams({
      cid: meta.courseId,
      sign: meta.courseSign,
      term: 'latest',
      uv_id: meta.uvId || '',
      classroom_id: String(classroomId),
    });
    chapterJson = await yktFetchJson(
      origin,
      `/mooc-api/v1/lms/learn/course/chapter?${qs.toString()}`,
      fetchOpts
    );
  } catch {
    return decks;
  }

  const chapters =
    chapterJson?.data?.course_chapter ||
    chapterJson?.data?.chapters ||
    chapterJson?.data?.list ||
    [];
  const leaves = collectChapterLeaves(chapters).filter(
    // Skip video (0), homework/quiz (6), discussion (4) unless unknown; focus on slides/docs/lessons
    (leaf) => leaf.leafId && !leaf.isLocked && ![0, 4, 6].includes(leaf.leafType)
  );

  if (leaves.length === 0) return decks;

  onProgress?.(`正在检查 ${leaves.length} 个章节学习单元...`);
  let orderCounter = 0;

  await runWithConcurrency(leaves, 4, async (leaf) => {
    try {
      const info = await yktFetchJson(
        origin,
        `/mooc-api/v1/lms/learn/leaf_info/${classroomId}/${leaf.leafId}/?classroom_id=${classroomId}`,
        fetchOpts
      );
      const ci = info?.data?.content_info || info?.data || {};
      orderCounter += 1;

      // Case 1: Leaf embeds a courseware_id (cards/detlist)
      const cwId = ci.courseware_id || ci.card_id || ci.leaf_type_id;
      if (leaf.leafType === 7 && cwId) {
        try {
          const cardData = await fetchCardCoursewareSlides(origin, classroomId, cwId, fetchOpts);
          if (cardData.slides.length > 0) {
            decks.push({
              id: `chapter_card_${cwId}`,
              sourceKey: `card:${cwId}`,
              sourceType: 'chapter',
              sourceLabel: '章节课件',
              title: leaf.name || cardData.title,
              chapterPath: leaf.chapterPath,
              createTime: info?.data?.create_time || orderCounter,
              slides: cardData.slides,
            });
            return;
          }
        } catch {
          // Continue checking other fields
        }
      }

      // Case 2: Leaf embeds a lesson_id (type 8)
      const lessonId = ci.lesson_id || (leaf.leafType === 8 ? ci.leaf_type_id : null);
      if (lessonId) {
        const lessonDecks = await fetchLessonPresentations(
          origin,
          classroomId,
          lessonId,
          leaf.name,
          fetchOpts
        );
        for (const ld of lessonDecks) {
          decks.push({
            id: `chapter_${ld.sourceKey}`,
            sourceKey: ld.sourceKey,
            sourceType: 'chapter',
            sourceLabel: '章节课堂',
            title: ld.title || leaf.name,
            chapterPath: leaf.chapterPath,
            createTime: info?.data?.create_time || orderCounter,
            slides: ld.slides,
          });
        }
        if (lessonDecks.length > 0) return;
      }

      // Case 3: Direct slides array in leaf_info
      const direct = extractSlidesFromPayload(info);
      if (direct.slides.length > 0) {
        decks.push({
          id: `chapter_leaf_${leaf.leafId}`,
          sourceKey: `leaf:${leaf.leafId}`,
          sourceType: 'chapter',
          sourceLabel: '章节图文',
          title: leaf.name || direct.title,
          chapterPath: leaf.chapterPath,
          createTime: info?.data?.create_time || orderCounter,
          slides: direct.slides,
        });
      }
    } catch {
      // Ignore inaccessible leaves
    }
  });

  return decks;
}

/**
 * Full multi-source courseware scan for a given classroom.
 * Returns normalized decks sorted chronologically (oldest -> newest).
 */
export async function scanCourseware(originInput, classroomId, options = {}, onProgress) {
  const origin = normalizeOrigin(originInput);
  const csrfToken = await getCsrfToken(origin);
  const fetchOpts = { ...options, classroomId, csrfToken };
  const includeChapter = options.includeChapter !== false;
  const interceptedDecks = Array.isArray(options.interceptedDecks) ? options.interceptedDecks : [];

  onProgress?.('正在获取课程信息...');
  const meta = await fetchClassroomMeta(origin, classroomId, fetchOpts);

  const decks = [];
  const seenSourceKeys = new Set();

  function addDeck(deck) {
    if (!deck || !Array.isArray(deck.slides) || deck.slides.length === 0) return;
    if (deck.sourceKey && seenSourceKeys.has(deck.sourceKey)) return;
    if (deck.sourceKey) seenSourceKeys.add(deck.sourceKey);
    decks.push(deck);
  }

  // 1. Scan learning logs (both pushed courseware & classroom lessons)
  const activities = await fetchAllLearningLogs(origin, classroomId, fetchOpts, onProgress);

  const cardActivities = [];
  const lessonActivities = [];

  for (const act of activities) {
    const type = Number(act.type ?? act.actype ?? -1);
    const cwId = String(act.courseware_id || act.id || '');
    if (!cwId) continue;

    if (type === 2) {
      cardActivities.push({
        coursewareId: cwId,
        title: act.title || act.name || `课件 ${cwId}`,
        createTime: Number(act.create_time || act.created || 0),
      });
    } else if (type === 14) {
      lessonActivities.push({
        lessonId: String(act.courseware_id || act.lesson_id || act.id),
        title: act.title || act.name || `课堂 ${cwId}`,
        createTime: Number(act.create_time || act.created || 0),
      });
    }
  }

  // Fetch all pushed courseware cards
  if (cardActivities.length > 0) {
    let done = 0;
    onProgress?.(`发现 ${cardActivities.length} 份推送课件，正在解析页码...`);
    await runWithConcurrency(cardActivities, 4, async (item) => {
      try {
        const res = await fetchCardCoursewareSlides(
          origin,
          classroomId,
          item.coursewareId,
          fetchOpts
        );
        if (res.slides.length > 0) {
          addDeck({
            id: `card_${item.coursewareId}`,
            sourceKey: `card:${item.coursewareId}`,
            sourceType: 'card',
            sourceLabel: '课件推送',
            title: item.title || res.title || `课件 ${item.coursewareId}`,
            createTime: item.createTime,
            slides: res.slides,
          });
        }
      } catch {
        // Ignore single failed card
      } finally {
        done += 1;
        onProgress?.(`解析推送课件 (${done}/${cardActivities.length})...`);
      }
      await sleep(30);
    });
  }

  // Fetch all classroom lesson PPTs
  if (lessonActivities.length > 0) {
    let done = 0;
    onProgress?.(`发现 ${lessonActivities.length} 节课堂记录，正在提取课堂 PPT...`);
    await runWithConcurrency(lessonActivities, 3, async (item) => {
      try {
        const lessonDecks = await fetchLessonPresentations(
          origin,
          classroomId,
          item.lessonId,
          item.title,
          fetchOpts
        );
        for (const ld of lessonDecks) {
          addDeck({
            id: `lesson_${ld.sourceKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
            sourceKey: ld.sourceKey,
            sourceType: 'lesson',
            sourceLabel: '课堂PPT',
            title: ld.title || item.title,
            createTime: item.createTime,
            slides: ld.slides,
          });
        }
      } catch {
        // Ignore lesson without PPT
      } finally {
        done += 1;
        onProgress?.(`提取课堂 PPT (${done}/${lessonActivities.length})...`);
      }
      await sleep(40);
    });
  }

  // 2. Scan MOOC chapter tree
  if (includeChapter) {
    const chapterDecks = await scanChapterCourseware(
      origin,
      classroomId,
      meta,
      fetchOpts,
      onProgress
    );
    for (const cd of chapterDecks) {
      addDeck(cd);
    }
  }

  // 3. Merge passively intercepted decks (matching this classroom or untagged)
  for (const cap of interceptedDecks) {
    if (
      cap.classroomId &&
      classroomId &&
      String(cap.classroomId) !== String(classroomId)
    ) {
      continue;
    }
    addDeck({
      id: cap.id || `captured_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      sourceKey: cap.sourceKey || `captured:${cap.id}`,
      sourceType: 'captured',
      sourceLabel: '页面捕获',
      title: cap.title || '页面实时捕获课件',
      createTime: cap.capturedAt || Date.now(),
      slides: cap.slides || [],
    });
  }

  // Default chronological order: oldest -> newest so Chapter 1 comes first when merged
  decks.sort((a, b) => (a.createTime || 0) - (b.createTime || 0));

  onProgress?.(`扫描完成，共发现 ${decks.length} 份课件`);
  return { meta, decks };
}
