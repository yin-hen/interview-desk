import { PRACTICE_MAX_ANSWER, PRACTICE_MAX_SECONDS } from '../../shared/practice.mjs';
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
  dialog.querySelector('.practice-session').textContent = session.title;
  const esc = ctx.escapeHtml;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let questions = [];
  let attempts = [];
  let index = 0;
  let reviewing = false;
  let retrying = false;
  let recording = null;
  let retainedAudio = null;
  let stopPlayback = null;
  let busy = false;
  let generation = 0;

  function close() {
    if (signal.aborted) return;
    lifetime.abort();
    stopPlayback?.();
    stopPlayback = null;
    attempts = [];
    retainedAudio = null;
    recording = null;
    if (busy) void ctx.api.cancelPracticeRequest().catch(() => {});
    dialog.close();
    dialog.remove();
    body.replaceChildren();
    const focus = opener.isConnected ? opener : Array.from(container.querySelectorAll('[data-act="practice"]'))
      .find((button) => button.closest('[data-session-id]').dataset.sessionId === session.id);
    focus?.focus();
  }

  function renderQuestion() {
    const question = questions[index];
    retainedAudio = null;
    status.textContent = '';
    body.innerHTML = `
      <p class="practice-progress">${retrying ? '重练' : '第'} ${index + 1} / ${questions.length} 题${question.type ? ` · ${esc(question.type)}` : ''}</p>
      <h3 tabindex="-1">${esc(question.text)}</h3>
      <label class="practice-answer">你的回答
        <textarea rows="6" maxlength="${PRACTICE_MAX_ANSWER}" placeholder="录音转写后可编辑，也可直接输入"></textarea>
      </label>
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
    stopPlayback?.();
    stopPlayback = null;
    const active = ++generation;
    const question = questions[index];
    const attempt = attempts[index];
    status.textContent = '';
    body.innerHTML = `
      <div class="practice-review-title"><h3 tabindex="-1">练习复盘</h3><span class="hint">已作答 ${attempts.filter(Boolean).length} / ${questions.length} 题</span></div>
      <div class="practice-questions" aria-label="选择复盘题目">${questions.map((_, number) =>
        `<button class="ws-btn" type="button" data-practice="select" data-index="${number}" aria-pressed="${number === index}">第 ${number + 1} 题${attempts[number] ? '' : ' · 跳过'}</button>`).join('')}</div>
      <h4>${esc(question.text)}</h4>
      <section class="practice-card"><h4>你的回答</h4><p class="practice-text">${esc(attempt?.answer || '已跳过这道题')}</p>
        ${attempt?.audio ? '<button class="link" type="button" data-practice="play">播放录音</button>' : ''}
      </section>
      <details class="practice-card" ${attempt?.previous ? '' : 'hidden'}><summary>上一次回答</summary><p class="practice-text">${esc(attempt?.previous)}</p></details>
      <section class="practice-card"><h4>题库参考</h4><p class="practice-reference practice-text">正在查找题库…</p></section>
      ${attempt ? `<section class="practice-card"><h4>回答反馈</h4><div class="practice-feedback"></div>
        <p class="hint">生成反馈会将题目、文字回答和匹配到的题库参考发给当前配置的大模型。</p>
        <button class="link" type="button" data-practice="feedback">${attempt.feedback?.length ? '重新生成反馈' : '生成反馈'}</button>
      </section>` : ''}
      <footer><button class="ws-btn primary" type="button" data-practice="retry">重练此题</button></footer>`;
    if (attempt?.feedback) renderFeedback(attempt.feedback);
    body.querySelector('h3').focus();
    void ctx.api.practiceReference(question.id).then((reference) => {
      if (signal.aborted || active !== generation) return;
      body.querySelector('.practice-reference').textContent = reference || '题库中暂无匹配的参考答案。';
    }).catch(() => {
      if (!signal.aborted && active === generation) body.querySelector('.practice-reference').textContent = '暂时无法读取题库。';
    });
  }

  function renderFeedback(items) {
    body.querySelector('.practice-feedback').innerHTML = items.length
      ? items.map(({ quote, suggestion }) => `<div><blockquote>${esc(quote)}</blockquote><p>${esc(suggestion)}</p></div>`).join('')
      : '<p class="hint">模型没有给出能对应原回答的建议，稍后可重新生成。</p>';
  }

  function setBusy(value, message = '') {
    busy = value;
    status.textContent = message;
    for (const el of body.querySelectorAll('button, textarea')) el.disabled = value;
    if (!reviewing && !value) syncAnswerControls();
  }

  function syncAnswerControls() {
    const text = body.querySelector('textarea');
    body.querySelector('[data-practice="submit"]').disabled = Boolean(recording) || !text.value.trim();
    for (const button of body.querySelectorAll('[data-practice="skip"], [data-practice="cancel-retry"]')) button.disabled = Boolean(recording);
    text.readOnly = Boolean(recording);
  }

  async function toggleRecording(button) {
    if (recording) {
      const audio = recording.stop();
      recording = null;
      button.textContent = '重新录音';
      retainedAudio = audio.byteLength ? audio : retainedAudio;
      if (!audio.byteLength) { status.textContent = '录音时间太短，请重试。'; syncAnswerControls(); return; }
      setBusy(true, '正在转写…');
      let message = '';
      try {
        const result = await ctx.api.transcribePracticeAnswer(audio);
        if (signal.aborted) return;
        if (result.ok && result.text) body.querySelector('textarea').value = result.text;
        else message = result.error || '没有识别到语音。可以重新录音或直接输入。';
      } catch {
        message = '转写失败，可以保留录音并直接输入回答。';
      } finally {
        if (!signal.aborted) setBusy(false, message);
      }
      if (!signal.aborted) body.querySelector('textarea').focus();
      return;
    }
    setBusy(true, '正在打开麦克风…');
    try {
      recording = await capturePracticeAudio({ deviceId: ctx.getState()?.config?.audio?.inputDeviceId, signal,
        onLimit: () => void toggleRecording(button) });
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

  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  body.addEventListener('input', syncAnswerControls);
  dialog.addEventListener('click', (event) => {
    const button = event.target.closest('[data-practice]');
    const action = button?.dataset.practice;
    if (action === 'close') { close(); return; }
    if (busy) return;
    if (action === 'record') void toggleRecording(button);
    if (action === 'feedback') void feedback();
    if (action === 'select') showReview(Number(button.dataset.index));
    if (action === 'cancel-retry') showReview();
    if (action === 'retry') {
      reviewing = false;
      retrying = true;
      ++generation;
      stopPlayback?.();
      stopPlayback = null;
      renderQuestion();
    }
    if (action === 'play') {
      if (stopPlayback) {
        stopPlayback();
        stopPlayback = null;
        button.textContent = '播放录音';
      } else {
        button.textContent = '停止播放';
        try {
          stopPlayback = playPracticeAudio(attempts[index].audio, () => {
            stopPlayback = null;
            button.textContent = '播放录音';
          });
        } catch {
          button.textContent = '播放录音';
          status.textContent = '无法播放录音。';
        }
      }
    }
    if (action !== 'submit' && action !== 'skip') return;
    if (recording) return;
    if (action === 'submit') {
      const answer = body.querySelector('textarea').value.trim();
      if (!answer) return;
      attempts[index] = { answer, audio: retainedAudio, previous: attempts[index]?.answer || '' };
    }
    if (retrying || index === questions.length - 1) showReview(retrying ? index : Math.max(0, attempts.findIndex(Boolean)));
    else { index += 1; renderQuestion(); }
  });

  dialog.showModal();
  status.textContent = '正在载入场次题目…';
  void ctx.api.practiceQuestions(session.id).then((items) => {
    if (signal.aborted) return;
    questions = items;
    attempts = Array(questions.length).fill(null);
    if (questions.length) renderQuestion();
    else status.textContent = '这个场次没有可以练习的题目。';
  }).catch(() => { if (!signal.aborted) status.textContent = '载入题目失败，请退出后重试。'; });
  return close;
}
