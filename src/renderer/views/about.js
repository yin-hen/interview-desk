// 关于：应用名与版本、项目介绍与地址、手动检查更新（只在点击时联网）、Star 请求。
const REASON_TEXT = {
  unconfigured: '项目尚未配置发布地址。',
  'local-only': '已开启「仅允许本机回环地址」，检查更新需要访问 api.github.com；可以手动打开 Releases 页。',
  timeout: '检查超时，请稍后重试或手动打开 Releases 页。',
  'rate-limited': 'GitHub 访问过于频繁（限流），请稍后重试或手动打开 Releases 页。',
  network: '检查失败：网络不可用或无法访问 api.github.com。',
  'http-error': '检查失败：GitHub 返回了异常响应。',
};

export default {
  id: 'about',
  title: '关于',
  styles: ['views/about.css'],

  mount(container, ctx) {
    const esc = ctx.escapeHtml;
    const state = ctx.getState();
    const version = String(state?.appVersion || '');
    const repoUrl = state?.projectUrl || '';
    const releasesUrl = repoUrl ? `${repoUrl}/releases` : '';
    container.innerHTML = `
      <section class="about-card" aria-label="应用信息">
        <h2 class="about-name">面试助手</h2>
        <p class="about-version">当前版本 <span id="aboutVersion">${esc(version || '未知')}</span></p>
        <p class="about-intro">悬浮窗实时转写面试官提问，命中题库直接给答案，没命中就走本地文档检索 + 大模型润色。兼容 OpenAI 协议，可自行选择云端大模型；转写、题库与文档检索都在本机完成，API Key 只存在你自己的电脑上。</p>
        ${repoUrl ? `<div class="inline-row wrap-row">
          <button class="link on" id="aboutOpenRepo" type="button">项目地址：${esc(repoUrl.replace('https://', ''))}</button>
        </div>` : ''}
      </section>

      <section class="about-card" aria-label="检查更新">
        <h2 class="about-name">检查更新</h2>
        ${repoUrl ? `<div class="inline-row wrap-row">
          <button class="pill small-pill" id="aboutCheckUpdate" type="button">检查更新</button>
          <button class="link" id="aboutOpenReleases" type="button">打开 Releases 页</button>
        </div>` : ''}
        <p class="about-status" id="aboutUpdateStatus" role="status" aria-live="polite">${repoUrl ? '只在点击「检查更新」时联网。' : REASON_TEXT.unconfigured}</p>
        <pre class="about-notes" id="aboutUpdateNotes" hidden></pre>
      </section>

      <section class="about-card" aria-label="更新日志">
        <h2 class="about-name">更新日志</h2>
        <details class="about-changelog" id="aboutChangelog">
          <summary>查看最近改动</summary>
          <div class="about-changelog-body">
            <p class="about-changelog-version">v${esc(version || '0.1.0')}（当前版本）</p>
            <ul>
              <li>主页新增「面试前检查」：大模型、语音识别、接口自检、画像、题库、录音一屏确认</li>
              <li>悬浮窗失败常驻提示与一键重试；未命中题库的问题可一键加入题库</li>
              <li>热词随画像预设保存，并可用 LLM 从简历 / JD 生成</li>
              <li>题库支持批量选择删除，导入前预览新增与重复题</li>
              <li>场次记录新增题库命中率与「只看未命中」筛选</li>
              <li>悬浮窗新增答案字号按钮 / 快捷键与重点句高亮</li>
              <li>默认大模型改为 qwen4-35b-a3b</li>
            </ul>
            ${repoUrl ? '<p class="hint">更早的版本说明见 GitHub Releases。</p>' : ''}
          </div>
        </details>
      </section>

      ${repoUrl ? `<p class="about-star">
        如果这个工具帮到你，欢迎去 GitHub 点个 Star ⭐
        <button class="link" id="aboutOpenStar" type="button">去点 Star</button>
      </p>` : ''}`;

    const statusEl = container.querySelector('#aboutUpdateStatus');
    const notesEl = container.querySelector('#aboutUpdateNotes');
    const checkBtn = container.querySelector('#aboutCheckUpdate');
    const releasesBtn = container.querySelector('#aboutOpenReleases');
    const open = (url) => {
      if (/^https?:\/\//i.test(url) && typeof ctx.api.openExternal === 'function') {
        void ctx.api.openExternal(url);
      }
    };
    const setStatus = (text, tone = '') => {
      statusEl.textContent = text;
      statusEl.dataset.tone = tone;
    };

    container.querySelector('#aboutOpenRepo')?.addEventListener('click', () => open(repoUrl));
    container.querySelector('#aboutOpenStar')?.addEventListener('click', () => open(repoUrl));
    releasesBtn?.addEventListener('click', () => open(releasesBtn.dataset.url || releasesUrl));

    checkBtn?.addEventListener('click', async () => {
      checkBtn.disabled = true;
      notesEl.hidden = true;
      setStatus('正在检查…');
      let result = null;
      try {
        result = await ctx.api.checkUpdate();
      } catch (error) {
        result = { ok: false, reason: 'network', message: error?.message || '' };
      }
      checkBtn.disabled = false;

      if (result?.ok) {
        if (result.newer) {
          setStatus(`发现新版本 v${result.latest}（当前 v${result.current}）`, 'warn');
          if (result.notes) {
            notesEl.textContent = result.notes;
            notesEl.hidden = false;
          }
          releasesBtn.textContent = `打开下载页（v${result.latest}）`;
          releasesBtn.dataset.url = result.url || releasesUrl;
          return;
        }
        setStatus(`已是最新版本（v${result.current}）`, 'ok');
        return;
      }
      setStatus(REASON_TEXT[result?.reason] || '检查失败，请稍后重试或手动打开 Releases 页。', 'bad');
    });

    return () => {};
  },
};
