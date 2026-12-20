/**
 * Toolbar Popup controller.
 */

let detectedContext = {
  origin: 'https://changjiang.yuketang.cn',
  classroomId: '',
};

async function init() {
  const dot = document.getElementById('statusDot');
  const titleEl = document.getElementById('statusTitle');
  const metaEl = document.getElementById('statusMeta');

  try {
    const [ctxResp, capResp] = await Promise.all([
      chrome.runtime.sendMessage({ type: 'GET_ACTIVE_YKT_CONTEXT' }),
      chrome.runtime.sendMessage({ type: 'GET_CAPTURED_DECKS' }),
    ]);

    const ctx = ctxResp?.context;
    const capCount = capResp?.decks?.length || 0;

    if (ctx?.found) {
      detectedContext = ctx;
      dot.classList.add('active');
      titleEl.textContent = ctx.classroomId
        ? `已识别当前课程（课堂 ID: ${ctx.classroomId}）`
        : '已检测到雨课堂标签页';
      metaEl.textContent =
        `${new URL(ctx.origin).hostname}` +
        (capCount > 0 ? ` · 已实时捕获 ${capCount} 份课件` : '');
    } else {
      titleEl.textContent = '就绪（将复用浏览器登录态）';
      metaEl.textContent =
        '目标站点：changjiang.yuketang.cn' +
        (capCount > 0 ? ` · 缓存 ${capCount} 份页面捕获课件` : '');
    }
  } catch {
    titleEl.textContent = '就绪';
  }

  document.getElementById('openWorkspaceBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({
      type: 'OPEN_WORKSPACE',
      origin: detectedContext.origin,
      classroomId: detectedContext.classroomId,
    });
    window.close();
  });

  document.getElementById('openYktBtn').addEventListener('click', async () => {
    await chrome.tabs.create({ url: 'https://changjiang.yuketang.cn/v2/web/index' });
    window.close();
  });
}

init();
