// 主页：面试窗口启动（收音模式 / 画像预设 / 回答模式 / 面试场次 / 保存面试录音 + 启动按钮）。
// 完全自包含：只依赖 ctx（见 workspace/shell.js 顶部注释）和 shared/answer-modes.mjs，不 import app.js。
// 运行状态、向量服务、快捷键、最近记录已分别归到「模型配置」「题库」「设置」「历史」页。
import { ANSWER_MODES, ANSWER_MODE_IDS, answerModeOptionLabel, normalizeAnswerMode } from '../../shared/answer-modes.mjs';

// 与悬浮窗 captureBar 里的选项保持一致（悬浮窗已轻量化，这三项只在主页改）
const CAPTURE_MODES = [
  ['channel', '双轨分离（系统声 + 麦克风，默认）'],
  ['single-manual', '同房间手动门控（共用一个麦克风或扬声器）'],
];

function isLoopbackUrl(raw) {
  if (!raw) return false;
  try {
    const host = new URL(String(raw).trim()).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '');
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default {
  id: 'home',
  title: '主页',
  styles: ['views/home.css'],

  mount(container, ctx) {
    const { escapeHtml } = ctx;

    container.innerHTML = `
      <div class="home-grid">
        <section class="home-card home-card-check" id="homeCheck">
          <div class="home-check-head" id="homeCheckHead" role="button" tabindex="0" aria-expanded="true">
            <span class="home-check-caret" id="homeCheckCaret" aria-hidden="true">▾</span>
            <h2>面试前检查</h2>
            <span class="home-check-summary" id="homeCheckSummary"></span>
          </div>
          <div class="home-check-body" id="homeCheckBody">
            <p class="home-check-intro" id="homeCheckIntro" hidden>第一次使用？按下面几项逐个配好就可以开始面试；点右边的链接会跳到对应页面，并标出那一页的要点。</p>
            <ul class="home-check-list" id="homeCheckList"></ul>
            <div class="home-check-actions">
              <button class="ws-btn" type="button" data-home-action="verify" id="homeBtnVerify">一键自检</button>
              <button class="ws-btn" type="button" id="homeCheckStart" data-check-start="1" hidden>去启动面试窗口</button>
              <span class="home-hint" id="homeCheckHint"></span>
            </div>
          </div>
        </section>
        <section class="home-card home-card-launch" id="homeLaunch">
          <div class="home-check-head" id="homeLaunchHead" role="button" tabindex="0" aria-expanded="true">
            <span class="home-check-caret" id="homeLaunchCaret" aria-hidden="true">▾</span>
            <h2>面试窗口</h2>
          </div>
          <div class="home-check-body" id="homeLaunchBody">
          <div class="home-form">
            <label class="home-field">
              <span class="home-field-label">收音模式</span>
              <select id="homeCaptureMode" class="home-select">
                ${CAPTURE_MODES.map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`).join('')}
              </select>
            </label>
            <label class="home-field">
              <span class="home-field-label">画像预设</span>
              <select id="homeCandidate" class="home-select"></select>
            </label>
            <label class="home-field">
              <span class="home-field-label">回答模式</span>
              <select id="homeAnswerMode" class="home-select" aria-describedby="homeModeHint">
                ${ANSWER_MODE_IDS.map((id) => `<option value="${id}">${escapeHtml(answerModeOptionLabel(id))}</option>`).join('')}
              </select>
              <span class="home-field-hint" id="homeModeHint"></span>
            </label>
            <label class="home-field">
              <span class="home-field-label">面试场次</span>
              <select id="homeSessionMode" class="home-select"></select>
              <span class="home-field-hint" id="homeSessionHint"></span>
            </label>
            <label class="home-field home-field-full" id="homeSessionTitleField" hidden>
              <span class="home-field-label">场次名称（可留空）</span>
              <input id="homeSessionTitle" class="home-select home-input" type="text" maxlength="60" placeholder="留空则自动命名" />
            </label>
          </div>
          <div class="home-keep">
            <label class="home-switch">
              <input type="checkbox" id="homeKeepEnabled" role="switch" />
              <span class="home-switch-track" aria-hidden="true"></span>
              <span class="home-switch-text">保存面试录音</span>
            </label>
            <p class="home-hint home-keep-note">打开后才会录音并保存文件，关掉则完全不录音；三项勾选决定保存哪几轨。清理与删除在「设置 → 数据与隐私 → 面试录音与转写」。<button class="link" type="button" data-home-goto="settings">去设置</button></p>
            <div class="home-keep-options" id="homeKeepOptions">
              <label class="home-check"><input type="checkbox" id="homeKeepLoopback" /><span>系统声（面试官）</span></label>
              <label class="home-check"><input type="checkbox" id="homeKeepMicrophone" /><span>麦克风（我）</span></label>
              <label class="home-check"><input type="checkbox" id="homeKeepMerged" /><span>混音轨（系统声 + 麦克风）</span></label>
              <p class="home-hint" id="homeRecordingHint"></p>
            </div>
          </div>
          </div>
        </section>
      </div>
      <footer class="home-launch-footer" aria-label="面试窗口操作">
        <p id="homeLaunchSummary" class="home-launch-summary"></p>
        <div class="home-actions">
          <button class="ws-btn primary" type="button" data-home-action="start-interview" id="homeBtnStart">启动面试窗口</button>
          <button class="ws-btn" type="button" data-home-action="stop-audio" id="homeBtnStop" hidden>停止收音</button>
          <button class="ws-btn" type="button" data-home-action="close-overlay" id="homeBtnCloseOverlay" disabled title="当前没有打开的悬浮窗">关闭悬浮窗</button>
          <button class="ws-btn" type="button" data-home-action="start-temp" id="homeBtnTemp" title="本次不保存任何文件，关闭悬浮窗后即无痕">启动临时窗口</button>
        </div>
      </footer>`;

    const startBtn = container.querySelector('#homeBtnStart');
    const stopBtn = container.querySelector('#homeBtnStop');
    const captureSel = container.querySelector('#homeCaptureMode');
    const candidateSel = container.querySelector('#homeCandidate');
    const answerSel = container.querySelector('#homeAnswerMode');
    const modeHint = container.querySelector('#homeModeHint');
    const keepEnabledEl = container.querySelector('#homeKeepEnabled');
    const keepOptions = container.querySelector('#homeKeepOptions');
    const keepLoopback = container.querySelector('#homeKeepLoopback');
    const keepMicrophone = container.querySelector('#homeKeepMicrophone');
    const keepMerged = container.querySelector('#homeKeepMerged');
    const recordingHint = container.querySelector('#homeRecordingHint');
    const sessionSel = container.querySelector('#homeSessionMode');
    const sessionTitleField = container.querySelector('#homeSessionTitleField');
    const sessionTitleInput = container.querySelector('#homeSessionTitle');
    const sessionHint = container.querySelector('#homeSessionHint');
    const tempBtn = container.querySelector('#homeBtnTemp');
    const closeOverlayBtn = container.querySelector('#homeBtnCloseOverlay');
    const checkHead = container.querySelector('#homeCheckHead');
    const checkBody = container.querySelector('#homeCheckBody');
    const checkCaret = container.querySelector('#homeCheckCaret');
    const checkSummary = container.querySelector('#homeCheckSummary');
    const checkList = container.querySelector('#homeCheckList');
    const checkHint = container.querySelector('#homeCheckHint');
    const checkIntro = container.querySelector('#homeCheckIntro');
    const checkStart = container.querySelector('#homeCheckStart');
    const verifyBtn = container.querySelector('#homeBtnVerify');
    const launchHead = container.querySelector('#homeLaunchHead');
    const launchBody = container.querySelector('#homeLaunchBody');
    const launchCaret = container.querySelector('#homeLaunchCaret');
    const launchSummary = container.querySelector('#homeLaunchSummary');

    let candidateSignature = '';
    let busy = false;
    let sessionOptions = [];
    let sessionSignature = '';
    let sessionChoice = 'current';


    // 状态卡已删除：这里只保留「启动 / 停止收音」按钮的可用性与文案
    function renderStatus(state) {
      const audio = state?.audio || {};
      const active = Boolean(audio.active);
      const starting = audio.state === 'starting';
      startBtn.textContent = starting ? '正在启动收音…' : active ? '回到面试窗口' : '启动面试窗口';
      if (!busy) startBtn.disabled = starting;
      stopBtn.hidden = !active;
      // 没有悬浮窗时「关闭悬浮窗」置灰；悬浮窗显示出来才可点
      const overlayVisible = Boolean(state?.window?.visible);
      if (!busy) closeOverlayBtn.disabled = !overlayVisible;
      closeOverlayBtn.title = overlayVisible ? '关闭悬浮窗（工作台保持打开）' : '当前没有打开的悬浮窗';
    }

    // 正在收音时关悬浮窗：让用户选「取消」还是「停止收音并关闭」
    async function askCloseWhileRecording() {
      if (typeof ctx.bridge.confirm === 'function') {
        const ok = await ctx.bridge.confirm({
          title: '正在收音',
          message: '关闭悬浮窗会中断当前收音；本场已经识别的问题和回答会保留。',
          confirmText: '停止收音并关闭',
          cancelText: '取消',
          danger: true,
        });
        return ok ? 'stop' : 'cancel';
      }
      return 'cancel';
    }

    // 回答模式保存期间不把状态推送回写下拉，避免用户刚选的值被拨回
    let answerModeSaving = 0;

    // 三项面试设置：值来自 app:state，改动直接走 saveConfig（与悬浮窗原来的处理器同一条 IPC）
    function renderControls(state, force = false) {
      const config = state?.config || {};
      const captureMode = config.audio?.captureMode === 'single-manual' ? 'single-manual' : 'channel';
      if (force || document.activeElement !== captureSel) captureSel.value = captureMode;

      const presets = Array.isArray(config.candidate?.presets) ? config.candidate.presets : [];
      const activeId = String(config.candidate?.activePresetId || '');
      const signature = JSON.stringify([activeId, presets.map((item) => [item.id, item.name, item.role])]);
      if (signature !== candidateSignature) {
        candidateSignature = signature;
        candidateSel.innerHTML =
          '<option value="">未启用画像</option>' +
          presets
            .map((item) => {
              const label = item.role ? `${item.name} · ${item.role}` : item.name;
              return `<option value="${escapeHtml(item.id)}">${escapeHtml(label)}</option>`;
            })
            .join('');
      }
      if (force || document.activeElement !== candidateSel) {
        candidateSel.value = presets.some((item) => item.id === activeId) ? activeId : '';
      }

      const mode = normalizeAnswerMode(config.llm?.answerMode);
      if (!answerModeSaving && (force || document.activeElement !== answerSel)) answerSel.value = mode;
      modeHint.textContent = ANSWER_MODES[normalizeAnswerMode(answerSel.value || mode)].description;

      // 录音保留：总开关关掉时只显示开关本身；打开后才显示三项（各自独立，未勾选的音源在录音结束后删除）
      const recording = config.recording || {};
      const keep = recording.keep || {};
      const keepEnabled = recording.keepEnabled !== false;
      if (force || document.activeElement !== keepEnabledEl) keepEnabledEl.checked = keepEnabled;
      keepOptions.hidden = !keepEnabled;
      if (force || document.activeElement !== keepLoopback) keepLoopback.checked = keep.loopback !== false;
      if (force || document.activeElement !== keepMicrophone) keepMicrophone.checked = keep.microphone !== false;
      if (force || document.activeElement !== keepMerged) keepMerged.checked = keep.merged !== false;
      recordingHint.textContent = keepEnabled
        ? '面试结束后按上面的勾选保存音频文件。'
        : '已关闭：面试不会录音，也不会保存任何音频文件。';
    }

    // 面试前检查：模型 / 接口自检 / 画像 / 题库 / 录音，每项可一键跳转对应页面
    const CHECK_OPEN_KEY = 'interview-assistant.home.check.open';
    let knowledgeStats = null;
    let verifyResult = null;
    let verifying = false;
    let checkOpen = (() => {
      try {
        const saved = localStorage.getItem(CHECK_OPEN_KEY);
        return saved === null ? null : saved === '1';
      } catch {
        return null;
      }
    })();

    function saveCheckOpen(open) {
      checkOpen = open;
      try {
        localStorage.setItem(CHECK_OPEN_KEY, open ? '1' : '0');
      } catch {
        /* 无痕模式下忽略 */
      }
    }

    const LAUNCH_OPEN_KEY = 'interview-assistant.home.launch.open';
    let launchOpen = (() => {
      try {
        const saved = localStorage.getItem(LAUNCH_OPEN_KEY);
        return saved === null ? true : saved === '1';
      } catch {
        return true;
      }
    })();

    function saveLaunchOpen(open) {
      launchOpen = open;
      try {
        localStorage.setItem(LAUNCH_OPEN_KEY, open ? '1' : '0');
      } catch {
        /* 无痕模式下忽略 */
      }
    }

    function renderLaunchHead() {
      if (!launchHead || !launchBody) return;
      launchBody.hidden = !launchOpen;
      launchHead.setAttribute('aria-expanded', String(launchOpen));
      launchCaret.textContent = launchOpen ? '▾' : '▸';
    }

    answerSel.addEventListener('workspace:reveal', () => revealInLaunch('#homeAnswerMode'));

    function renderLaunchSummary(state) {
      const current = currentSessionInfo(state);
      const choice = sessionChoice || sessionSel?.value || 'current';
      const sessionText =
        choice === 'new'
          ? '新建场次'
          : choice === 'current'
            ? `继续「${current.title}」`
            : '继续历史场次';
      const answerMode = ANSWER_MODES[normalizeAnswerMode(answerSel.value || state?.config?.llm?.answerMode)];
      launchSummary.textContent = `${sessionText} · ${answerMode.shortLabel} · 录音${keepEnabledEl.checked ? '开' : '关'}`;
    }

    async function loadKnowledgeStats() {
      try {
        const snapshot = await ctx.api.getKnowledge?.();
        knowledgeStats = snapshot?.stats || null;
      } catch {
        knowledgeStats = null;
      }
      renderCheck(ctx.getState());
    }

    function checkRows(state) {
      const config = state?.config || {};
      const llm = config.llm || {};
      const asr = config.asr || {};
      const candidate = config.candidate || {};
      const recording = config.recording || {};
      const keepOn = recording.keepEnabled !== false;
      const services = verifyResult?.status || state?.services || {};
      const preset = (candidate.presets || []).find((item) => item.id === candidate.activePresetId);
      const asrOk = services?.asr?.ok;
      const llmOk = services?.llm?.ok;
      const llmLocal = isLoopbackUrl(llm.baseUrl);
      const llmReady = Boolean(llm.baseUrl) && (Boolean(llm.hasApiKey) || llmLocal || llmOk === true);
      const llmKeyDetail = llm.hasApiKey
        ? '已填 API Key'
        : llmLocal
          ? '本机服务（无需 Key）'
          : llmOk === true
            ? '接口已验证'
            : '未填 API Key';
      const stats = knowledgeStats;
      const rows = [
        {
          id: 'llm',
          ok: llmReady,
          label: '大模型',
          detail: llm.baseUrl
            ? `${llm.model || '未指定模型'} · ${llmKeyDetail}`
            : '未配置接口地址',
          why: '负责把召回内容润色成答案；本机服务可不填 Key，或切到「纯本地召回」模式。',
          action: 'models',
          actionLabel: '去配置',
          actionLabelOk: llmOk === false ? '' : '更改',
          note: 'mp-page-tips',
        },
        {
          id: 'asr',
          ok: Boolean(asr.url),
          label: '语音识别',
          detail: asr.url
            ? `${asr.model || '未指定模型'} · ${asr.hasApiKey ? '已填 API Key' : '未填 Key（本地服务可留空）'}`
            : '未配置接口地址',
          why: '把面试官和你的发言转成文字；本地服务不需要 Key。',
          action: 'models',
          actionLabel: '去配置',
          actionLabelOk: asrOk === false ? '' : '更改',
          note: 'mp-page-tips',
        },
        {
          id: 'verify',
          ok: asrOk === true && llmOk === true,
          warn: asrOk === undefined && llmOk === undefined,
          label: '接口自检',
          detail:
            asrOk === undefined && llmOk === undefined
              ? '尚未检测：点「一键自检」验证语音识别与大模型'
              : `语音识别 ${asrOk ? '正常' : '异常'} · 大模型 ${llmOk ? '正常' : '异常'}`,
          why: '确认上面两项真的连得上，避免面试中才发现没配好。',
          action: '',
          actionLabel: '',
        },
        {
          id: 'candidate',
          ok: Boolean(preset),
          warn: !preset,
          label: '画像预设',
          detail: preset
            ? `${preset.name}${preset.role ? ` · ${preset.role}` : ''}`
            : '未启用：答案不会针对简历与岗位',
          why: '让答案贴合你的简历和目标岗位，而不是泛泛而谈。',
          action: 'settings',
          actionLabel: '去选择',
          tab: 'models',
          note: 'settings-profile-tips',
        },
        {
          id: 'knowledge',
          ok: Boolean(stats && (stats.qaCount > 0 || stats.docCount > 0)),
          warn: !stats || (stats.qaCount === 0 && stats.docCount === 0),
          label: '题库与文档',
          detail: stats ? `${stats.qaCount} 道高频题 · ${stats.docCount} 份文档` : '正在读取…',
          why: '面试时优先从题库和文档召回原文，回答更准也更快。',
          action: 'bank',
          actionLabel: '去题库',
          note: 'bank-intro',
        },
        {
          id: 'recording',
          ok: true,
          label: '录音',
          detail: keepOn
            ? '已开启：面试会录音并按勾选保存'
            : '未开启：面试不会录音，也不保存音频',
          why: '开关决定面试是否录音；三项勾选决定保存哪几轨。',
          action: '',
          actionLabel: '',
          // 未开启时引导到本页下方的录音开关（只定位高亮，不替用户打开）
          scroll: keepOn ? '' : 'homeKeep',
          scrollLabel: '去打开',
        },
      ];
      return rows;
    }

    // 把本页某个区域滚到视野中间并高亮一下（只引导视线，不替用户操作）
    function flashElement(el, { scroll = true } = {}) {
      if (!el) return false;
      if (scroll) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.remove('note-flash');
      void el.offsetWidth; // 重新触发一次动画
      el.classList.add('note-flash');
      setTimeout(() => el.classList.remove('note-flash'), 2600);
      return true;
    }

    // 「去打开」指向卡片里的录音设置：收起时先临时展开再定位高亮。
    // 只改内存里的 launchOpen，不写 localStorage，保留用户保存的「收起」偏好。
    function revealInLaunch(selector) {
      const target = container.querySelector(selector);
      if (!target) return false;
      if (launchBody && launchBody.hidden) {
        launchOpen = true;
        renderLaunchHead();
      }
      return flashElement(target);
    }

    function renderCheck(state) {
      if (!checkList) return;
      const rows = checkRows(state);
      const blocking = rows.filter((row) => row.ok === false).length;
      const warns = rows.filter((row) => row.ok !== false && row.warn).length;
      checkSummary.textContent = blocking
        ? `${blocking} 项需要处理`
        : warns
          ? `${warns} 项建议确认`
          : '全部就绪';
      checkSummary.className = `home-check-summary ${blocking ? 'bad' : warns ? 'warn' : 'ok'}`;
      checkList.innerHTML = rows
        .map(
          (row) => `<li class="home-check-row ${row.ok ? 'ok' : row.warn ? 'warn' : 'bad'}" data-check-id="${row.id}">
            <span class="home-check-dot" aria-hidden="true"></span>
            <span class="home-check-label">${escapeHtml(row.label)}</span>
            <span class="home-check-detail">${escapeHtml(row.detail)}</span>
            ${row.action ? `<button class="link" type="button" data-check-goto="${row.action}"${row.tab ? ` data-check-tab="${row.tab}"` : ''}${row.note ? ` data-check-note="${row.note}"` : ''}>${escapeHtml(row.ok && row.actionLabelOk ? row.actionLabelOk : row.actionLabel)}</button>` : ''}
            ${row.scroll ? `<button class="link" type="button" data-check-scroll="${row.scroll}">${escapeHtml(row.scrollLabel)}</button>` : ''}
            ${row.why ? `<span class="home-check-why">${escapeHtml(row.why)}</span>` : ''}
          </li>`,
        )
        .join('');
      const llmCfg = state?.config?.llm || {};
      const llmReadyForStart =
        Boolean(llmCfg.baseUrl) &&
        (Boolean(llmCfg.hasApiKey) || isLoopbackUrl(llmCfg.baseUrl) || verifyResult?.status?.llm?.ok === true);
      const firstRun = !llmReadyForStart;
      if (checkIntro) checkIntro.hidden = !firstRun;
      const verifyOk = verifyResult?.status?.asr?.ok === true && verifyResult?.status?.llm?.ok === true;
      if (checkStart) checkStart.hidden = !verifyOk;
      const open = checkOpen === null ? firstRun : checkOpen;
      checkBody.hidden = !open;
      checkHead.setAttribute('aria-expanded', String(open));
      checkCaret.textContent = open ? '▾' : '▸';
      checkHint.textContent = verifyOk
        ? '自检通过：下一步可以点下方的「启动面试窗口」开始面试。'
        : firstRun
          ? '首次使用：先在「模型配置」配好大模型（本机服务可留空 Key），再回来点「一键自检」。'
          : verifyResult
            ? `上次自检：${formatTime(verifyResult.at)}`
            : '';
    }

    async function runVerify() {
      if (verifying) return;
      verifying = true;
      verifyBtn.disabled = true;
      verifyBtn.textContent = '自检中…';
      try {
        const status = await ctx.api.verifyServices();
        verifyResult = { at: Date.now(), status };
        const ok = Boolean(status?.asr?.ok) && Boolean(status?.llm?.ok);
        ctx.toast(ok ? '自检通过：语音识别与大模型均可用' : '自检发现问题，详见「面试前检查」');
      } catch (error) {
        ctx.toast(`自检失败：${error.message}`);
      } finally {
        verifying = false;
        verifyBtn.disabled = false;
        verifyBtn.textContent = '一键自检';
        renderCheck(ctx.getState());
      }
    }

    function renderAll(state) {
      renderStatus(state);
      renderControls(state);
      renderSessionOptions(state);
      renderCheck(state);
      renderLaunchHead();
    }

    function currentSessionInfo(state) {
      const session = state?.session || {};
      return {
        id: String(session.id || ''),
        title: String(session.title || '当前场次'),
        qaCount: Number(session.qaCount) || 0,
        ephemeral: Boolean(session.ephemeral),
      };
    }

    function audioBusy(state) {
      const audio = state?.audio || {};
      return Boolean(audio.active) || audio.state === 'starting' || audio.state === 'stopping';
    }

    async function loadSessions() {
      try {
        const result = await ctx.api.listHistory({ limit: 1 });
        sessionOptions = Array.isArray(result?.sessions) ? result.sessions : [];
      } catch {
        sessionOptions = [];
      }
      renderSessionOptions(ctx.getState(), true);
    }

    // 面试场次下拉：继续当前 / 新建（可命名）/ 继续某个历史场次。
    // 只记录选择，真正生效在点「启动面试窗口」「启动临时窗口」时（切换会结束当前场次并清空上下文）
    function renderSessionOptions(state, force = false) {
      const current = currentSessionInfo(state);
      const busyAudio = audioBusy(state);
      const history = sessionOptions.filter((item) => item?.id && item.id !== current.id);
      const signature = JSON.stringify([
        current.id,
        current.title,
        current.qaCount,
        current.ephemeral,
        history.map((item) => [item.id, item.title, item.qaCount, item.startedAt]),
      ]);
      if (force || signature !== sessionSignature) {
        sessionSignature = signature;
        sessionSel.innerHTML =
          `<option value="current">继续当前场次：${escapeHtml(current.title)}（${current.qaCount} 题）</option>` +
          '<option value="new">新建场次（可命名）</option>' +
          history
            .map(
              (item) =>
                `<option value="${escapeHtml(item.id)}">继续历史：${escapeHtml(item.title || '未命名场次')}（${Number(item.qaCount) || 0} 题 · ${escapeHtml(formatTime(item.startedAt))}）</option>`,
            )
            .join('');
      }
      if (![...sessionSel.options].some((option) => option.value === sessionChoice)) {
        sessionChoice = 'current';
      }
      if (force || document.activeElement !== sessionSel) sessionSel.value = sessionChoice;
      sessionTitleField.hidden = sessionChoice !== 'new';
      sessionSel.disabled = busyAudio;
      tempBtn.disabled = busyAudio;
      if (busyAudio) {
        sessionHint.textContent = '正在收音：先停止收音，再切换场次或启动临时窗口。';
      } else if (current.ephemeral) {
        sessionHint.textContent = '当前是临时窗口（不保存任何文件）；启动面试窗口会先结束它。';
      } else if (sessionChoice === 'new') {
        sessionHint.textContent = '点「启动面试窗口」时结束当前场次并新建一个；名称留空则自动命名。';
      } else if (sessionChoice === 'current') {
        sessionHint.textContent = `沿用当前场次「${current.title}」：启动时载入它已有的问答并回放到悬浮窗。`;
      } else {
        sessionHint.textContent = '点「启动面试窗口」时切回该场次，并把它最近 20 轮问答恢复进上下文、回放到悬浮窗。';
      }
      renderLaunchSummary(state);
    }

    async function applySessionChoice() {
      const state = ctx.getState() || {};
      const current = currentSessionInfo(state);
      const choice = sessionChoice;
      if (audioBusy(state)) {
        ctx.toast('正在收音：请先停止收音再切换场次');
        return false;
      }
      if (current.ephemeral) {
        // 临时窗口不留痕：先结束它，再按选择继续
        await ctx.api.endEphemeralSession?.();
      } else if (sessionChoice !== 'current' && current.qaCount > 0) {
        const actionText = sessionChoice === 'new' ? '新建场次' : '切回历史场次';
        const ok = ctx.bridge.confirm
          ? await ctx.bridge.confirm({
              title: actionText,
              message: `当前场次「${current.title}」已有 ${current.qaCount} 题，${actionText}会结束它并清空当前上下文。继续？`,
              confirmText: actionText,
              cancelText: '取消',
            })
          : true;
        if (!ok) return false;
      }
      if (sessionChoice === 'new') {
        const title = sessionTitleInput.value.trim();
        const next = await ctx.api.newInterviewSession({ title, resetContext: true });
        ctx.toast(`已新建场次：${next?.title || ''}`);
        sessionChoice = 'current';
        sessionTitleInput.value = '';
        await loadSessions();
      } else if (sessionChoice !== 'current') {
        const res = await ctx.api.switchInterviewSession(sessionChoice);
        if (!res?.ok) {
          ctx.toast(res?.error || '切换场次失败');
          return false;
        }
        ctx.toast(`已切回场次：${res.session?.title || ''}（恢复 ${res.restoredCount || 0} 轮上下文）`);
        sessionChoice = 'current';
        await loadSessions();
      }
      if (choice === 'current') {
        // 继续当前场次：把本场已有问答恢复进上下文，并回放到悬浮窗
        const res = await ctx.api.restoreSessionContext?.();
        if (res?.ok && res.skipped) {
          ctx.toast(`沿用当前场次：上下文已就绪（共 ${res.restoredCount || 0} 轮）`);
        } else if (res?.ok) {
          ctx.toast(res.restoredCount ? `已载入本场 ${res.restoredCount} 轮历史问答` : '本场暂无历史问答');
        } else if (res?.error) {
          ctx.toast(res.error);
        }
      }
      return true;
    }

    async function savePatch(patch, okMessage) {
      try {
        const res = await ctx.api.saveConfig(patch);
        const current = ctx.getState();
        if (res?.config && current) current.config = res.config;
        ctx.toast(okMessage);
      } catch (error) {
        ctx.toast(`保存失败：${error.message}`);
      } finally {
        renderControls(ctx.getState(), true);
      }
    }

    captureSel.addEventListener('change', () => {
      const captureMode = captureSel.value === 'single-manual' ? 'single-manual' : 'channel';
      void savePatch(
        { audio: { captureMode } },
        captureMode === 'single-manual' ? '已切换：同房间手动门控' : '已切换：双轨分离',
      );
    });

    candidateSel.addEventListener('change', () => {
      const activePresetId = candidateSel.value;
      const preset = (ctx.getState()?.config?.candidate?.presets || []).find(
        (item) => item.id === activePresetId,
      );
      void savePatch(
        { candidate: { activePresetId } },
        preset ? `已切换画像：${preset.name}` : '已关闭简历/岗位画像',
      );
    });

    function saveRecordingKeep(message = '已更新保存录音设置') {
      void savePatch(
        {
          recording: {
            keepEnabled: keepEnabledEl.checked,
            keep: {
              loopback: keepLoopback.checked,
              microphone: keepMicrophone.checked,
              merged: keepMerged.checked,
            },
          },
        },
        message,
      );
    }

    keepEnabledEl.addEventListener('change', () => {
      // 先立刻收起/展开三项，再落盘
      keepOptions.hidden = !keepEnabledEl.checked;
      saveRecordingKeep(keepEnabledEl.checked ? '已开启保存面试录音' : '已关闭保存面试录音：不保存音频文件');
      renderLaunchSummary(ctx.getState());
    });
    keepLoopback.addEventListener('change', () => saveRecordingKeep());
    keepMicrophone.addEventListener('change', () => saveRecordingKeep());
    keepMerged.addEventListener('change', () => saveRecordingKeep());


    sessionSel.addEventListener('change', () => {
      sessionChoice = sessionSel.value || 'current';
      renderSessionOptions(ctx.getState(), true);
    });

    answerSel.addEventListener('change', () => {
      renderLaunchSummary(ctx.getState());
      const answerMode = normalizeAnswerMode(answerSel.value);
      modeHint.textContent = ANSWER_MODES[answerMode].description;
      answerModeSaving += 1;
      void savePatch(
        { llm: { answerMode } },
        `已切换：${ANSWER_MODES[answerMode]?.shortLabel || answerMode}`,
      ).finally(() => {
        answerModeSaving = Math.max(0, answerModeSaving - 1);
        renderControls(ctx.getState(), true);
      });
    });

    async function runAction(action) {
      if (action === 'verify') {
        await runVerify();
        return;
      }
      if (action === 'start-interview') {
        if (busy) return;
        busy = true;
        startBtn.disabled = true;
        try {
          // 先按「面试场次」下拉落地场次（继续当前 / 新建 / 切回历史），再开窗口
          const applied = await applySessionChoice();
          if (applied) {
            // 只显示悬浮窗并把工作台收进任务栏（点悬浮窗 ✕ 会再唤回工作台）；
            // 收音由用户自己开始：快捷键或悬浮窗里的「开始收音」
            await ctx.openOverlay();
            await ctx.api.minimizeWorkspace?.();
            await ctx.openOverlay();
            const keys = ctx.bridge.formatAccelerator?.(ctx.getState()?.shortcuts?.toggleAudio);
            const combo = Array.isArray(keys) && keys.length ? keys.join('+') : '';
            ctx.toast(
              combo
                ? `已显示面试窗口，按 ${combo} 或点「开始收音」开始收音`
                : '已显示面试窗口，按快捷键或点「开始收音」开始收音',
            );
          }
        } finally {
          busy = false;
          renderAll(ctx.getState());
        }
        return;
      }
      if (action === 'stop-audio') {
        await ctx.api.setAudioActive(false);
        ctx.toast('已停止收音');
        return;
      }
      if (action === 'close-overlay') {
        if (busy) return;
        const state = ctx.getState() || {};
        if (!state?.window?.visible) return;
        busy = true;
        closeOverlayBtn.disabled = true;
        try {
          const audio = state.audio || {};
          const recording = Boolean(audio.active) || audio.state === 'starting';
          if (recording) {
            const choice = await askCloseWhileRecording();
            if (choice !== 'stop') return;
            await ctx.api.setAudioActive(false);
          }
          await ctx.api.hideWindow();
          // 临时窗口关闭即无痕：与悬浮窗右上角 ✕ 保持一致
          if (ctx.getState()?.session?.ephemeral) await ctx.api.endEphemeralSession?.();
          ctx.toast('已关闭悬浮窗');
        } finally {
          busy = false;
          renderAll(ctx.getState());
        }
        return;
      }
      if (action === 'start-temp') {
        if (busy) return;
        busy = true;
        try {
          const state = ctx.getState() || {};
          const current = currentSessionInfo(state);
          if (audioBusy(state)) {
            ctx.toast('正在收音：请先停止收音再启动临时窗口');
            return;
          }
          if (!current.ephemeral && current.qaCount > 0) {
            const ok = ctx.bridge.confirm
              ? await ctx.bridge.confirm({
                  title: '启动临时窗口',
                  message: `当前场次「${current.title}」已有 ${current.qaCount} 题，启动临时窗口会结束它。继续？`,
                  confirmText: '启动临时窗口',
                  cancelText: '取消',
                })
              : true;
            if (!ok) return;
          }
          await ctx.api.newInterviewSession({ ephemeral: true, resetContext: true });
          sessionChoice = 'current';
          await loadSessions();
          await ctx.openOverlay();
          await ctx.api.minimizeWorkspace?.();
          await ctx.openOverlay();
          ctx.toast('已启动临时窗口：本次不保存任何文件，关闭悬浮窗后即无痕');
        } finally {
          busy = false;
          renderAll(ctx.getState());
        }
        return;
      }
    }

    container.addEventListener('click', (event) => {
      const action = event.target.closest('[data-home-action]')?.dataset.homeAction;
      if (action) {
        void runAction(action).catch((error) => ctx.toast(`操作失败：${error.message}`));
        return;
      }
      const scrollButton = event.target.closest('[data-check-scroll]');
      if (scrollButton) {
        revealInLaunch('.home-keep');
        return;
      }
      const startButton = event.target.closest('[data-check-start]');
      if (startButton) {
        startBtn.focus({ preventScroll: true });
        flashElement(startBtn, { scroll: false });
        return;
      }
      const gotoButton = event.target.closest('[data-check-goto]');
      if (gotoButton) {
        ctx.navigate(gotoButton.dataset.checkGoto, {
          tab: gotoButton.dataset.checkTab || '',
          note: gotoButton.dataset.checkNote || '',
        });
        return;
      }
      const homeGoto = event.target.closest('[data-home-goto]')?.dataset.homeGoto;
      if (homeGoto) {
        ctx.navigate(homeGoto);
        return;
      }
      if (event.target.closest('#homeLaunchHead')) {
        saveLaunchOpen(launchBody.hidden);
        renderLaunchHead();
        return;
      }
      if (event.target.closest('#homeCheckHead')) {
        saveCheckOpen(checkBody.hidden);
        renderCheck(ctx.getState());
      }
    });

    checkHead.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      saveCheckOpen(checkBody.hidden);
      renderCheck(ctx.getState());
    });

    launchHead?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      saveLaunchOpen(launchBody.hidden);
      renderLaunchHead();
    });

    const offState = ctx.onState(renderAll);
    const offHistory = ctx.api.onHistoryAdded?.(() => {
      void loadSessions();
    });
    void loadSessions();
    void loadKnowledgeStats();

    return () => {
      offState();
      offHistory?.();
    };
  },
};
