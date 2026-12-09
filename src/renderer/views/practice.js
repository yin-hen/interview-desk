import {
  PRACTICE_MAX_ANSWER, PRACTICE_MAX_DOCUMENTS, PRACTICE_MAX_MATERIAL_CHARS,
  PRACTICE_MAX_SECONDS, PRACTICE_QUESTION_COUNT,
} from '../../shared/practice.mjs';
import { capturePracticeAudio, playPracticeAudio } from './practice-audio.js';

export function openPractice(container, ctx, session, opener) {
  const dialog = document.createElement('dialog');
  dialog.className = 'practice-dialog';
  dialog.setAttribute('aria-labelledby', 'practiceTitle');
  dialog.innerHTML = `
    <header><h2 id="practiceTitle">模拟面试</h2><button class="link" type="button" data-practice="close">退出练习</button></header>
    <div class="practice-content">
      <p class="practice-session"></p>
      <p class="hint">本次练习的回答和录音将在退出时清除。</p>
      <p class="hint practice-status" role="status"></p>
      <div class="practice-body"></div>
    </div>`;
  container.append(dialog);
  const body = dialog.querySelector('.practice-body');
  const status = dialog.querySelector('.practice-status');
  dialog.querySelector('.practice-session').textContent = session?.title || '根据资料出题';
  const esc = ctx.escapeHtml;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let preparing = !session;
  let questions = [];
  let attempts = [];
  let index = 0;
  let reviewing = false;
  let retrying = false;
  let recording = null;
  let retainedAudio = null;
  let recordingDraft = null;
  let stopPlayback = null;
  let playingKey = '';
  let autoStopped = false;
  let recordingSeconds = 0;
  const references = [];
  let busy = false;
  let generation = 0;
  let confirmDialogEl = null;

  function hasProgress() {
    if (attempts.some(Boolean)) return true;
    if (recording || recordingDraft) return true;
    if (!preparing && !reviewing) {
      const draft = body.querySelector('textarea')?.value?.trim();
      if (draft) return true;
    }
    return false;
  }

  function requestClose() {
    if (signal.aborted) return;
    if (!hasProgress()) {
      close();
      return;
    }
    if (confirmDialogEl) return;
    const sub = document.createElement('dialog');
    sub.className = 'practice-dialog practice-confirm';
    sub.setAttribute('role', 'alertdialog');
    sub.innerHTML = `
      <header><h3>退出模拟面试？</h3></header>
      <div class="practice-content">
        <p>本次练习的回答、录音和反馈将在退出时清除，无法恢复。${reviewing ? '如需保留，可先点「导出练习记录」。' : ''}</p>
        <footer>
          <button class="ws-btn" type="button" data-confirm="stay">继续练习</button>
          <button class="ws-btn danger" type="button" data-confirm="leave">退出并清除</button>
        </footer>
      </div>`;
    const cleanupSub = () => {
      if (confirmDialogEl === sub) confirmDialogEl = null;
      if (sub.open) sub.close();
      sub.remove();
    };
    sub.addEventListener('cancel', (event) => {
      event.preventDefault();
      cleanupSub();
    });
    sub.addEventListener('click', (event) => {
      const choice = event.target.closest('[data-confirm]')?.dataset.confirm;
      if (choice === 'stay') {
        cleanupSub();
        return;
      }
      if (choice === 'leave') {
        cleanupSub();
        close();
      }
    });
    confirmDialogEl = sub;
    dialog.append(sub);
    sub.showModal();
    sub.querySelector('[data-confirm="stay"]')?.focus();
  }

  function close() {
    if (signal.aborted) return;
    if (confirmDialogEl) {
      if (confirmDialogEl.open) confirmDialogEl.close();
      confirmDialogEl.remove();
      confirmDialogEl = null;
    }
    lifetime.abort();
    stopAudioPlayback();
    attempts = [];
    questions = [];
    references.length = 0;
    retainedAudio = null;
    recordingDraft = null;
    recording = null;
    if (busy || !session) void ctx.api.cancelPracticeRequest().catch(() => {});
    dialog.close();
    dialog.remove();
    body.replaceChildren();
    const focus = opener.isConnected ? opener : Array.from(container.querySelectorAll('[data-act="practice"]'))
      .find((button) => button.closest('[data-session-id]').dataset.sessionId === session?.id);
    focus?.focus();
  }

  function begin(items) {
    preparing = false;
    questions = items;
    attempts = Array(questions.length).fill(null);
    renderQuestion();
  }

  function syncMaterialControls() {
    const selected = body.querySelectorAll('.practice-materials input:checked');
    const paste = body.querySelector('.practice-paste textarea');
    for (const checkbox of body.querySelectorAll('.practice-materials input')) {
      checkbox.disabled = busy || (!checkbox.checked && selected.length >= PRACTICE_MAX_DOCUMENTS);
    }
    body.querySelector('[data-practice="generate"]').disabled = busy || (!selected.length && !paste.value.trim());
  }

  async function showMaterials() {
    status.textContent = '正在载入题库资料…';
    let materials = [];
    let listError = '';
    try {
      materials = await ctx.api.listPracticeMaterials();
    } catch {
      listError = '暂时无法读取题库资料，仍可粘贴正文。';
    }
    if (signal.aborted) return;
    status.textContent = listError;
    body.innerHTML = `
      <h3 tabindex="-1">选择出题资料</h3>
      <fieldset class="practice-materials">
        <legend>题库文档（最多选 ${PRACTICE_MAX_DOCUMENTS} 份）</legend>
        ${materials.length ? materials.map(({ id, title, categoryLabel, charCount }) => `
          <label><input type="checkbox" value="${esc(id)}">
          <span>${esc(title)} <small class="hint">${esc(categoryLabel || '资料')} · ${charCount} 字</small></span></label>`).join('')
          : '<p class="hint">可先在题库导入简历、岗位 JD 或其他文档。</p><button class="link" type="button" data-practice="bank">打开题库</button>'}
      </fieldset>
      <label class="practice-answer practice-paste">粘贴资料（可单独使用）
        <textarea rows="4" maxlength="${PRACTICE_MAX_MATERIAL_CHARS}" placeholder="粘贴简历、项目经历或岗位要求"></textarea>
      </label>
      <p class="hint">生成时会将已选文档和粘贴的正文发给当前配置的大模型。每份文档使用前 ${PRACTICE_MAX_MATERIAL_CHARS} 字。</p>
      <footer><button class="ws-btn primary" type="button" data-practice="generate" disabled>生成 ${PRACTICE_QUESTION_COUNT} 道题</button></footer>`;
    body.querySelector('h3').focus();
  }

  async function generate() {
    const documentIds = Array.from(body.querySelectorAll('.practice-materials input:checked'), (input) => input.value);
    const pastedText = body.querySelector('.practice-paste textarea').value.trim();
    if (!documentIds.length && !pastedText) return;
    setBusy(true, '正在根据资料出题…');
    let error = '暂时无法生成题目，请重试。';
    try {
      const result = await ctx.api.generatePracticeQuestions({ documentIds, pastedText });
      if (signal.aborted) return;
      if (result.ok) {
        busy = false;
        begin(result.questions);
        return;
      }
      error = result.error || error;
    } catch {
      // IPC connection failed. The form remains available for a retry.
    } finally {
      if (!signal.aborted && preparing) {
        setBusy(false, error);
        body.querySelector('[data-practice="generate"]').focus();
      }
    }
  }

  function renderQuestion() {
    const question = questions[index];
    retainedAudio = null;
    recordingDraft = null;
    status.textContent = '';
    body.innerHTML = `
      <p class="practice-progress">${retrying ? '重练' : '第'} ${index + 1} / ${questions.length} 题${question.type ? ` · ${esc(question.type)}` : ''}</p>
      <h3 tabindex="-1">${esc(question.text)}</h3>
      <label class="practice-answer">你的回答
        <textarea rows="6" maxlength="${PRACTICE_MAX_ANSWER}" placeholder="录音转写后可编辑，也可直接输入"></textarea>
      </label>
      <section class="practice-card practice-draft" aria-label="新录音的转写" hidden>
        <h4>新录音的转写</h4><p class="practice-text"></p>
        <footer>
          <button class="link" type="button" data-practice="discard-recording">保留当前回答</button>
          <button class="ws-btn" type="button" data-practice="accept-recording">采用新录音和转写</button>
        </footer>
      </section>
      <p class="hint">每题最多录音 ${PRACTICE_MAX_SECONDS} 秒。结束录音后，音频由当前配置的语音识别服务转写。</p>
      <footer>
        <button class="ws-btn" type="button" data-practice="record">开始录音</button>
        ${retrying ? '<button class="link" type="button" data-practice="cancel-retry">取消重练</button>' : '<button class="link" type="button" data-practice="skip">跳过</button>'}
        <button class="ws-btn primary" type="button" data-practice="submit" disabled>${retrying ? '提交重答' : index + 1 === questions.length ? '完成并复盘' : '提交并继续'}</button>
      </footer>`;
    body.querySelector('h3').focus();
  }

  function showReview(nextIndex = index) {
    reviewing = true;
    retrying = false;
    index = nextIndex;
    stopAudioPlayback();
    const active = ++generation;
    const question = questions[index];
    const attempt = attempts[index];
    status.textContent = '';
    body.innerHTML = `
      <div class="practice-review-title"><h3 tabindex="-1">练习复盘</h3><span class="hint">已作答 ${attempts.filter(Boolean).length} / ${questions.length} 题</span>
        <span class="practice-review-tools">
          <button class="link" type="button" data-practice="feedback-all">生成全部反馈</button>
          <button class="link" type="button" data-practice="export">导出练习记录</button>
        </span></div>
      <div class="practice-questions" aria-label="选择复盘题目">${questions.map((_, number) =>
        `<button class="ws-btn" type="button" data-practice="select" data-index="${number}" aria-pressed="${number === index}">第 ${number + 1} 题${attempts[number] ? '' : ' · 跳过'}</button>`).join('')}</div>
      <h4>${esc(question.text)}</h4>
      <section class="practice-card"><h4>你的回答</h4><p class="practice-text">${esc(attempt?.answer || '已跳过这道题')}</p>
        ${attempt?.audio ? '<button class="link" type="button" data-practice="play" data-play-key="current">播放本次录音</button>' : ''}
      </section>
      <details class="practice-card" ${attempt?.previous ? '' : 'hidden'}><summary>上一次回答</summary><p class="practice-text">${esc(attempt?.previous)}</p>
        ${attempt?.previousAudio ? '<button class="link" type="button" data-practice="play" data-play-key="previous">播放上次录音</button>' : ''}</details>
      ${question.source ? `<section class="practice-card practice-source"><h4>出题依据 · ${esc(question.source.title)}</h4>
        <blockquote class="practice-text">${esc(question.source.quote)}</blockquote></section>` : ''}
      <section class="practice-card"><h4>题库参考</h4><p class="practice-reference practice-text">正在查找题库…</p></section>
      ${attempt ? `<section class="practice-card"><h4>回答反馈</h4><div class="practice-feedback"></div>
        <p class="hint">生成反馈会将题目、文字回答${question.source ? '、出题依据' : ''}和匹配到的题库参考发给当前配置的大模型。</p>
        <button class="link" type="button" data-practice="feedback">${attempt.feedback?.length ? '重新生成反馈' : '生成反馈'}</button>
      </section>` : ''}
      <footer>
        ${session ? '' : '<button class="link" type="button" data-practice="reselect">重新选择资料</button>'}
        <button class="ws-btn primary" type="button" data-practice="retry">重练此题</button>
      </footer>`;
    if (attempt?.feedback) renderFeedback(attempt.feedback);
    syncReviewTools();
    body.querySelector('h3').focus();
    void ctx.api.practiceReference(question.id).then((reference) => {
      if (signal.aborted || active !== generation) return;
      references[index] = reference || '';
      body.querySelector('.practice-reference').textContent = reference || '题库中暂无匹配的参考答案。';
    }).catch(() => {
      if (!signal.aborted && active === generation) body.querySelector('.practice-reference').textContent = '暂时无法读取题库。';
    });
  }

  function stopAudioPlayback() {
    stopPlayback?.();
    stopPlayback = null;
    playingKey = '';
  }

  function syncPlayButtons() {
    for (const button of body.querySelectorAll('[data-practice="play"]')) {
      const key = button.dataset.playKey || 'current';
      button.textContent = playingKey === key ? '停止播放' : key === 'previous' ? '播放上次录音' : '播放本次录音';
    }
  }

  function syncReviewTools() {
    const missing = attempts.filter((item) => item && !item.feedback?.length).length;
    const all = body.querySelector('[data-practice="feedback-all"]');
    if (all) {
      all.disabled = !missing;
      all.textContent = missing ? `生成全部反馈（${missing}）` : '生成全部反馈';
    }
    const single = body.querySelector('[data-practice="feedback"]');
    if (single) single.textContent = attempts[index]?.feedback?.length ? '重新生成反馈' : '生成反馈';
  }

  async function feedbackAll() {
    const pending = questions
      .map((_, number) => number)
      .filter((number) => attempts[number] && !attempts[number].feedback?.length);
    if (!pending.length) {
      status.textContent = '已作答的题目都有反馈了。';
      return;
    }
    let failed = 0;
    for (const [position, number] of pending.entries()) {
      setBusy(true, `正在生成反馈…（${position + 1} / ${pending.length}）`);
      try {
        const result = await ctx.api.reviewPracticeAnswer({ id: questions[number].id, answer: attempts[number].answer });
        if (signal.aborted) return;
        if (result.ok) attempts[number].feedback = result.feedback;
        else failed += 1;
      } catch {
        if (signal.aborted) return;
        failed += 1;
      }
      if (reviewing && number === index) renderFeedback(attempts[number].feedback || []);
    }
    if (signal.aborted) return;
    setBusy(false, failed ? `有 ${failed} 道题的反馈生成失败，可单独重试。` : `已生成 ${pending.length} 道题的反馈。`);
    if (reviewing) {
      if (attempts[index]?.feedback) renderFeedback(attempts[index].feedback);
      syncReviewTools();
      body.querySelector('[data-practice="feedback-all"]')?.focus();
    }
  }

  function buildExportMarkdown() {
    const lines = [
      '# 模拟面试练习记录',
      '',
      `- 题目来源：${session ? `场次「${session.title || ''}」` : '根据资料出题'}`,
      `- 已作答 ${attempts.filter(Boolean).length} / ${questions.length} 题`,
      `- 导出时间：${new Date().toLocaleString('zh-CN')}`,
      '',
    ];
    questions.forEach((question, number) => {
      const attempt = attempts[number];
      lines.push(`## 第 ${number + 1} 题：${question.text}`, '');
      if (question.source) lines.push(`> 出题依据（《${question.source.title}》）：${question.source.quote}`, '');
      if (references[number]) lines.push('### 题库参考', '', references[number], '');
      if (!attempt) {
        lines.push('（已跳过）', '');
        return;
      }
      lines.push('### 你的回答', '', attempt.answer, '');
      if (attempt.previous) lines.push('### 上一次回答', '', attempt.previous, '');
      if (attempt.feedback?.length) {
        lines.push('### 反馈', '');
        for (const { quote, suggestion } of attempt.feedback) lines.push(`> ${quote}`, '', `- ${suggestion}`, '');
      }
    });
    return lines.join('\n');
  }

  async function exportRecord() {
    setBusy(true, '正在导出…');
    try {
      const result = await ctx.api.exportPracticeRecord({
        markdown: buildExportMarkdown(),
        filename: `模拟面试练习记录-${new Date().toISOString().slice(0, 10)}.md`,
      });
      if (signal.aborted) return;
      if (result?.ok) setBusy(false, `已导出到 ${result.filePath}`);
      else setBusy(false, result?.cancelled ? '已取消导出。' : result?.error || '导出失败。');
    } catch {
      if (!signal.aborted) setBusy(false, '导出失败。');
    }
  }

  function renderFeedback(items) {
    body.querySelector('.practice-feedback').innerHTML = items.length
      ? items.map(({ quote, suggestion }) => `<div><blockquote>${esc(quote)}</blockquote><p>${esc(suggestion)}</p></div>`).join('')
      : '<p class="hint">模型没有给出能对应原回答的建议，稍后可重新生成。</p>';
  }

  function setBusy(value, message = '') {
    busy = value;
    status.textContent = message;
    for (const el of body.querySelectorAll('button, textarea, input')) el.disabled = value;
    if (preparing) syncMaterialControls();
    else if (!reviewing && !value) syncAnswerControls();
  }

  function syncAnswerControls() {
    const text = body.querySelector('textarea');
    body.querySelector('[data-practice="submit"]').disabled = Boolean(recording || recordingDraft) || !text.value.trim();
    body.querySelector('[data-practice="record"]').disabled = Boolean(recordingDraft);
    for (const button of body.querySelectorAll('[data-practice="skip"], [data-practice="cancel-retry"]')) button.disabled = Boolean(recording);
    text.readOnly = Boolean(recording);
  }

  function resolveRecordingDraft(accept) {
    const text = body.querySelector('textarea');
    if (accept) {
      retainedAudio = recordingDraft.audio;
      text.value = recordingDraft.text;
    }
    recordingDraft = null;
    body.querySelector('.practice-draft').hidden = true;
    status.textContent = '';
    syncAnswerControls();
    text.focus();
  }

  async function toggleRecording(button) {
    if (recording) {
      const audio = recording.stop();
      recording = null;
      const autoStoppedNow = autoStopped;
      autoStopped = false;
      recordingSeconds = 0;
      button.textContent = '重新录音';
      if (!audio.byteLength) { status.textContent = '录音时间太短，请重试。'; syncAnswerControls(); return; }
      setBusy(true, '正在转写…');
      let message = '';
      const text = body.querySelector('textarea');
      try {
        const result = await ctx.api.transcribePracticeAnswer(audio);
        if (signal.aborted) return;
        if (result.ok && result.text) {
          if (retainedAudio || text.value.trim()) {
            recordingDraft = { audio, text: result.text };
            const draft = body.querySelector('.practice-draft');
            draft.querySelector('.practice-text').textContent = result.text;
            draft.hidden = false;
          } else {
            retainedAudio = audio;
            text.value = result.text;
          }
        } else message = result.error || '没有识别到语音。可以重新录音或直接输入。';
      } catch {
        message = '转写失败。可以重新录音或继续编辑回答。';
      } finally {
        if (!signal.aborted) {
          if (message && !retainedAudio && !text.value.trim()) retainedAudio = audio;
          const notice = autoStoppedNow ? `已到 ${PRACTICE_MAX_SECONDS} 秒上限，录音已自动结束。` : '';
          setBusy(false, [message, notice].filter(Boolean).join(' '));
        }
      }
      if (!signal.aborted) body.querySelector(recordingDraft ? '[data-practice="discard-recording"]' : 'textarea').focus();
      return;
    }
    const interviewAudio = ctx.getState()?.audio;
    if (interviewAudio?.active || interviewAudio?.restartPending) {
      status.textContent = '面试正在收音，为避免抢麦克风，练习录音已停用。请先停止收音。';
      return;
    }
    setBusy(true, '正在打开麦克风…');
    autoStopped = false;
    recordingSeconds = 0;
    try {
      recording = await capturePracticeAudio({
        deviceId: ctx.getState()?.config?.audio?.inputDeviceId,
        signal,
        onLimit: () => {
          autoStopped = true;
          void toggleRecording(button);
        },
        onProgress: (seconds) => {
          const whole = Math.floor(seconds);
          if (!recording || whole === recordingSeconds) return;
          recordingSeconds = whole;
          button.textContent = `结束录音并转写 · 剩余 ${Math.max(0, PRACTICE_MAX_SECONDS - whole)} 秒`;
        },
      });
      button.textContent = '结束录音并转写';
      setBusy(false, '正在录音');
    } catch {
      if (!signal.aborted) setBusy(false, '无法打开麦克风。请检查系统权限与输入设备，或直接输入回答。');
    }
    if (!signal.aborted) button.focus();
  }

  async function feedback() {
    const attempt = attempts[index];
    setBusy(true, '正在生成反馈…');
    let message = '';
    try {
      const result = await ctx.api.reviewPracticeAnswer({ id: questions[index].id, answer: attempt.answer });
      if (signal.aborted) return;
      if (result.ok) {
        attempt.feedback = result.feedback;
        renderFeedback(attempt.feedback);
        if (attempt.feedback.length) body.querySelector('[data-practice="feedback"]').textContent = '重新生成反馈';
        syncReviewTools();
      } else message = result.error;
    } catch {
      message = '生成反馈失败，请重试。';
    } finally {
      if (!signal.aborted) {
        setBusy(false, message);
        body.querySelector('[data-practice="feedback"]').focus();
      }
    }
  }

  dialog.addEventListener('cancel', (event) => {
    if (event.target !== dialog) return;
    event.preventDefault();
    requestClose();
  });
  body.addEventListener('input', () => {
    if (preparing) syncMaterialControls();
    else if (!reviewing) syncAnswerControls();
  });
  dialog.addEventListener('click', (event) => {
    if (confirmDialogEl && confirmDialogEl.contains(event.target)) return;
    const button = event.target.closest('[data-practice]');
    const action = button?.dataset.practice;
    if (action === 'close') { requestClose(); return; }
    if (busy) return;
    if (preparing) {
      if (action === 'generate') void generate();
      if (action === 'bank') { close(); void ctx.navigate('bank'); }
      return;
    }
    if (action === 'record') void toggleRecording(button);
    if (recordingDraft && (action === 'accept-recording' || action === 'discard-recording')) {
      resolveRecordingDraft(action === 'accept-recording');
    }
    if (action === 'feedback') void feedback();
    if (action === 'feedback-all') void feedbackAll();
    if (action === 'export') void exportRecord();
    if (action === 'reselect') {
      stopAudioPlayback();
      preparing = true;
      reviewing = false;
      retrying = false;
      questions = [];
      attempts = [];
      references.length = 0;
      index = 0;
      retainedAudio = null;
      recordingDraft = null;
      ++generation;
      void showMaterials();
      return;
    }
    if (action === 'select') showReview(Number(button.dataset.index));
    if (action === 'cancel-retry') showReview();
    if (action === 'retry') {
      reviewing = false;
      retrying = true;
      ++generation;
      stopAudioPlayback();
      renderQuestion();
    }
    if (action === 'play') {
      const key = button.dataset.playKey || 'current';
      if (playingKey === key) {
        stopAudioPlayback();
        syncPlayButtons();
      } else {
        const audio = key === 'previous' ? attempts[index]?.previousAudio : attempts[index]?.audio;
        if (!audio) return;
        stopAudioPlayback();
        playingKey = key;
        syncPlayButtons();
        try {
          stopPlayback = playPracticeAudio(audio, () => {
            stopPlayback = null;
            playingKey = '';
            syncPlayButtons();
          });
        } catch {
          stopAudioPlayback();
          syncPlayButtons();
          status.textContent = '无法播放录音。';
        }
      }
    }
    if (action !== 'submit' && action !== 'skip') return;
    if (recording) return;
    if (action === 'submit') {
      if (recordingDraft) return;
      const answer = body.querySelector('textarea').value.trim();
      if (!answer) return;
      attempts[index] = {
        answer,
        audio: retainedAudio,
        previous: attempts[index]?.answer || '',
        previousAudio: attempts[index]?.audio || null,
      };
    }
    if (retrying || index === questions.length - 1) showReview(retrying ? index : Math.max(0, attempts.findIndex(Boolean)));
    else { index += 1; renderQuestion(); }
  });

  dialog.showModal();
  if (preparing) void showMaterials();
  else {
    status.textContent = '正在载入场次题目…';
    void ctx.api.practiceQuestions(session.id).then((items) => {
      if (signal.aborted) return;
      if (items.length) begin(items);
      else status.textContent = '这个场次没有可以练习的题目。';
    }).catch(() => { if (!signal.aborted) status.textContent = '载入题目失败，请退出后重试。'; });
  }
  return close;
}
