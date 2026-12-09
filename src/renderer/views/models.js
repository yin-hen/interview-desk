// 模型配置：预设一键切换 + 四类模型连接（LLM / ASR / 向量 / 视觉）。
import { applyDismissible } from './dismissible.js';
// 连接表单的读写与保存逻辑仍在 app.js（ctx.bridge.mountModels / saveModelSettings）。
export default {
  id: 'models',
  title: '模型配置',
  styles: ['views/models.css'],

  async mount(container, ctx) {
    const esc = ctx.escapeHtml;
    container.innerHTML = `
      <div class="page-tips" data-note-id="mp-page-tips">
        <strong>本页要点</strong>
        <ul>
          <li>先填「接口地址 + 模型名 + API Key」；也可以用下方的预设一键切换。</li>
          <li>填完点底部「保存连接设置」，再点「验证接口」（或回主页「一键自检」）确认大模型与语音识别可用。</li>
          <li>向量与视觉只有用离线文档检索、截图答题时才需要，可以先跳过。</li>
        </ul>
      </div>

      <section class="mp-presets" aria-label="模型预设">
        <h2>模型预设</h2>
        <div class="mp-preset-bar">
          <label class="mp-preset-pick">当前预设
            <select id="mpPresetSelect" class="home-select"></select>
          </label>
          <button class="pill small-pill" id="mpApplyPreset" type="button">切换应用</button>
          <button class="link" id="mpUpdatePreset" type="button">更新到当前预设</button>
          <button class="link danger" id="mpDeletePreset" type="button">删除预设</button>
        </div>
        <p class="mp-summary" id="mpPresetSummary"></p>
        <div class="inline-row profile-bar">
          <input id="mpPresetName" maxlength="60" placeholder="新预设名称，如：公司代理 / 阿里云百炼" />
          <button class="pill small-pill" id="mpSavePreset" type="button">把当前配置另存为预设</button>
        </div>
        <p class="field-help" id="mpPresetHelp" data-note-id="mp-preset-help"></p>
        <div class="mp-env" id="mpEnv" hidden>
          <p class="mp-env-text" id="mpEnvText"></p>
          <div class="mp-env-actions" id="mpEnvActions"></div>
        </div>
        <p class="mp-warning" id="mpPresetWarning" hidden></p>
      </section>

      <section class="mp-host" id="mpModelsHost"></section>

      <div class="mp-footer">
        <button class="ws-btn primary" id="mpSave" type="button">保存连接设置</button>
        <button class="ws-btn" id="mpQuickVerify" type="button">验证接口</button>
        <span class="hint" id="mpSaveHint" role="status" aria-live="polite"></span>
      </div>`;

    const presetSel = container.querySelector('#mpPresetSelect');
    const applyBtn = container.querySelector('#mpApplyPreset');
    const updateBtn = container.querySelector('#mpUpdatePreset');
    const deleteBtn = container.querySelector('#mpDeletePreset');
    const savePresetBtn = container.querySelector('#mpSavePreset');
    const nameInput = container.querySelector('#mpPresetName');
    const summaryEl = container.querySelector('#mpPresetSummary');
    const helpEl = container.querySelector('#mpPresetHelp');
    const warningEl = container.querySelector('#mpPresetWarning');
    const envBox = container.querySelector('#mpEnv');
    const envText = container.querySelector('#mpEnvText');
    const envActions = container.querySelector('#mpEnvActions');
    const saveBtn = container.querySelector('#mpSave');
    const quickVerifyBtn = container.querySelector('#mpQuickVerify');
    const saveHint = container.querySelector('#mpSaveHint');
    const host = container.querySelector('#mpModelsHost');

    let presets = null;
    let activeSignature = '';
    // 待用户决定的环境变量授权：{ presetId, candidates }
    let envPrompt = null;

    const activeItem = () => (presets?.items || []).find((item) => item.id === presetSel.value) || null;

    function renderPresets() {
      const items = presets?.items || [];
      presetSel.innerHTML = items
        .map(
          (item) =>
            `<option value="${esc(item.id)}">${esc(item.name)}${item.builtin ? '（内置）' : ''}</option>`,
        )
        .join('');
      presetSel.value = presets?.activeId || 'custom';
      const item = activeItem();
      summaryEl.textContent = item
        ? [item.desc, item.summary].filter(Boolean).join(' · ')
        : '';
      deleteBtn.disabled = !item || item.builtin || item.id === 'custom';
      updateBtn.disabled = deleteBtn.disabled;
      helpEl.textContent =
        `预设会一次性切换 LLM、语音识别、向量与视觉四类模型配置。切换前，当前配置会自动存回对应的可编辑预设。` +
        `自定义预设保存在你的用户数据目录（${presets?.path || 'model-presets.json'}），属于用户数据，不进安装包、不上传；最多 ${presets?.maxUserPresets || 12} 套。`;
      warningEl.hidden = !presets?.warning;
      warningEl.textContent = presets?.warning ? `预设文件提示：${presets.warning}` : '';
      renderEnv();
      // textContent 会清掉子节点：每次重渲染后重新补上说明框的关闭按钮
      applyDismissible(container);
    }

    /**
     * 环境变量授权提示：
     *   切换到引用这些变量的预设时问一次（没发现变量就不问），选完提示框就消失；
     *   已授权则留一行，随时可以取消授权；「暂不」不留任何状态，下次切换再问。
     */
    function renderEnv() {
      const item = activeItem();
      const consent = item?.envConsent || {};
      const granted = Object.keys(consent).filter((name) => consent[name] === 'granted');
      const prompt = envPrompt && item && envPrompt.presetId === item.id ? envPrompt : null;
      const candidates = prompt?.candidates || [];
      if (prompt && candidates.length) {
        envText.textContent =
          `检测到本机环境变量 ${candidates.join('、')}（阿里云百炼常用）。` +
          '授权后只把变量名写进配置，Key 运行时从环境变量读取，不会保存到任何文件；' +
          '不授权则该预设不带 Key，需要你自己在连接设置里填。下次切换到这个预设时还会再问一次。';
        envActions.innerHTML =
          candidates
            .map(
              (name) =>
                `<button class="pill small-pill" type="button" data-env-action="grant" data-env-name="${esc(name)}">授权使用 ${esc(name)}</button>`,
            )
            .join('') + '<button class="link" type="button" data-env-action="decline">暂不</button>';
        envBox.hidden = false;
        return;
      }
      if (granted.length) {
        const present = (presets?.envCandidates || []).includes(granted[0]);
        envText.textContent =
          `已授权使用环境变量 ${granted.join('、')}：只保存变量名，Key 运行时从环境变量读取，不落盘。` +
          (present ? '' : '（本机现在找不到这个变量，Key 不会生效）');
        envActions.innerHTML =
          '<button class="link danger" type="button" data-env-action="revoke">取消授权</button>';
        envBox.hidden = false;
        return;
      }
      envBox.hidden = true;
      envText.textContent = '';
      envActions.innerHTML = '';
    }

    async function handleEnvAction(action, envName) {
      const item = activeItem();
      const presetId = envPrompt?.presetId || item?.id || '';
      if (!presetId) return;
      try {
        if (action === 'grant' || action === 'decline') {
          const res = await ctx.api.setModelPresetEnvConsent({
            presetId,
            envName: action === 'grant' ? envName : '',
            granted: action === 'grant',
          });
          envPrompt = null;
          await reload(res?.presets);
          ctx.toast(
            action === 'grant'
              ? `已授权使用 ${envName}`
              : '已选择暂不；下次切换到这个预设时会再问一次',
          );
        } else if (action === 'revoke') {
          const res = await ctx.api.revokeModelPresetEnv(presetId);
          envPrompt = null;
          await reload(res?.presets);
          ctx.toast('已取消授权，配置里的环境变量引用已清除');
        }
      } catch (error) {
        ctx.toast(`操作失败：${error.message}`);
      }
    }

    async function reload(next) {
      presets = next || (await ctx.api.listModelPresets());
      activeSignature = String(presets?.activeId || '');
      renderPresets();
      ctx.bridge.refreshModelSettings?.();
    }

    async function confirmDiscard(message) {
      if (!ctx.bridge.isSettingsDirty?.()) return true;
      return Boolean(
        await ctx.bridge.confirm?.({
          title: '放弃未保存的连接修改？',
          message,
          confirmText: '继续',
          cancelText: '返回保存',
          danger: true,
        }),
      );
    }

    async function applyPreset() {
      const id = presetSel.value;
      if (!id) return;
      if (id === presets?.activeId) {
        ctx.toast('当前已在使用该预设');
        return;
      }
      if (!(await confirmDiscard('切换预设会用预设里的配置覆盖当前连接设置，未保存的修改会丢失。'))) {
        return;
      }
      try {
        const res = await ctx.api.applyModelPreset(id);
        const env = res?.env || null;
        envPrompt =
          env?.needsConsent && (env.candidates || []).length
            ? { presetId: res?.id || id, candidates: env.candidates }
            : null;
        await reload(res?.presets);
        ctx.toast(`已切换预设：${res?.name || id}`);
      } catch (error) {
        ctx.toast(`切换失败：${error.message}`);
      }
    }

    async function savePreset() {
      const name = nameInput.value.trim();
      if (!name) {
        ctx.toast('先填写新预设名称');
        nameInput.focus();
        return;
      }
      if (ctx.bridge.isSettingsDirty?.()) {
        ctx.toast('连接设置有未保存的修改：先点「保存连接设置」，再另存为预设');
        return;
      }
      try {
        const res = await ctx.api.saveModelPreset({ name });
        nameInput.value = '';
        await reload(res?.presets);
        ctx.toast(`已另存预设：${res?.name || name}`);
      } catch (error) {
        ctx.toast(`保存预设失败：${error.message}`);
      }
    }

    async function updatePreset() {
      const item = activeItem();
      if (!item || item.builtin || item.id === 'custom') return;
      if (ctx.bridge.isSettingsDirty?.()) {
        ctx.toast('连接设置有未保存的修改：先点「保存连接设置」，再更新预设');
        return;
      }
      try {
        const res = await ctx.api.saveModelPreset({ id: item.id, name: item.name });
        await reload(res?.presets);
        ctx.toast(`已把当前配置更新到预设：${res?.name || item.name}`);
      } catch (error) {
        ctx.toast(`更新预设失败：${error.message}`);
      }
    }

    async function deletePreset() {
      const item = activeItem();
      if (!item || item.builtin || item.id === 'custom') return;
      const ok = await ctx.bridge.confirm?.({
        title: '删除预设？',
        message: `确定删除预设「${item.name}」吗？当前生效的模型配置不会改变。`,
        confirmText: '删除',
        cancelText: '取消',
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await ctx.api.deleteModelPreset(item.id);
        await reload(res?.presets);
        ctx.toast(`已删除预设：${item.name}`);
      } catch (error) {
        ctx.toast(`删除失败：${error.message}`);
      }
    }

    async function saveConnections() {
      saveBtn.disabled = true;
      try {
        const res = await ctx.bridge.saveModelSettings?.();
        saveHint.textContent = res?.ok ? '连接设置已保存' : res?.error || '保存失败';
        saveHint.classList.toggle('bad', !res?.ok);
        if (res?.ok) await reload();
      } catch (error) {
        saveHint.textContent = `保存失败：${error.message}`;
        saveHint.classList.add('bad');
      } finally {
        saveBtn.disabled = false;
      }
    }

    applyBtn.addEventListener('click', () => void applyPreset());
    envBox.addEventListener('click', (event) => {
      const button = event.target.closest('[data-env-action]');
      if (!button) return;
      void handleEnvAction(button.dataset.envAction || '', button.dataset.envName || '');
    });
    savePresetBtn.addEventListener('click', () => void savePreset());
    updateBtn.addEventListener('click', () => void updatePreset());
    deleteBtn.addEventListener('click', () => void deletePreset());
    saveBtn.addEventListener('click', () => void saveConnections());
    quickVerifyBtn?.addEventListener('click', async () => {
      if (ctx.bridge.isSettingsDirty?.()) {
        await saveConnections();
        if (ctx.bridge.isSettingsDirty?.()) return;
      }
      quickVerifyBtn.disabled = true;
      const orig = quickVerifyBtn.textContent;
      quickVerifyBtn.textContent = '验证中…';
      try {
        const status = await ctx.api.verifyServices?.();
        const llmOk = Boolean(status?.llm?.ok);
        const asrOk = Boolean(status?.asr?.ok);
        saveHint.classList.toggle('bad', !(llmOk && asrOk));
        saveHint.textContent =
          llmOk && asrOk
            ? '验证通过：大模型与语音识别均可用'
            : `大模型 ${llmOk ? '正常' : '异常'} · 语音识别 ${asrOk ? '正常' : '异常'}`;
        ctx.toast(saveHint.textContent);
      } catch (error) {
        saveHint.classList.add('bad');
        saveHint.textContent = `验证失败：${error.message}`;
      } finally {
        quickVerifyBtn.disabled = false;
        quickVerifyBtn.textContent = orig;
      }
    });

    // 连接表单的未保存标记沿用 app.js 的 settingsDirty
    const markDirty = () => {
      ctx.bridge.markSettingsDirty?.();
      saveHint.classList.remove('bad');
      saveHint.textContent = '有未保存的修改';
    };
    host.addEventListener('input', markDirty);
    host.addEventListener('change', markDirty);

    const restore = ctx.bridge.mountModels?.(host);
    const offState = ctx.onState((state) => {
      const activeId = String(state?.modelPresets?.activeId || '');
      if (activeId && activeId !== activeSignature) void reload();
    });
    await reload();

    return () => {
      offState?.();
      if (typeof restore === 'function') restore();
    };
  },
};
