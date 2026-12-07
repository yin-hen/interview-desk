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
        <p class="mp-warning" id="mpPresetWarning" hidden></p>
      </section>

      <section class="mp-host" id="mpModelsHost"></section>

      <div class="mp-footer">
        <button class="pill" id="mpSave" type="button">保存连接设置</button>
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
    const saveBtn = container.querySelector('#mpSave');
    const saveHint = container.querySelector('#mpSaveHint');
    const host = container.querySelector('#mpModelsHost');

    let presets = null;
    let activeSignature = '';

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
        `预设会一次性切换 LLM、语音识别、向量与视觉四类模型配置；切换前当前配置会自动存回当前预设（内置预设只读，不会被覆盖）。` +
        `自定义预设保存在你的用户数据目录（${presets?.path || 'model-presets.json'}），属于用户数据，不进安装包、不上传；最多 ${presets?.maxUserPresets || 12} 套。`;
      warningEl.hidden = !presets?.warning;
      warningEl.textContent = presets?.warning ? `预设文件提示：${presets.warning}` : '';
      // textContent 会清掉子节点：每次重渲染后重新补上说明框的关闭按钮
      applyDismissible(container);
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
    savePresetBtn.addEventListener('click', () => void savePreset());
    updateBtn.addEventListener('click', () => void updatePreset());
    deleteBtn.addEventListener('click', () => void deletePreset());
    saveBtn.addEventListener('click', () => void saveConnections());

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
