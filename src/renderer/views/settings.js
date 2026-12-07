// 设置：复用设置弹窗（5 个分类页签保留在页面里）。
// 逻辑仍在 app.js（通过 ctx.bridge.mountSettings）；离开页面时若有未保存修改会先确认。
import { applyDismissible } from './dismissible.js';

export default {
  id: 'settings',
  title: '设置',
  styles: ['views/settings.css'],

  mount(container, ctx) {
    container.innerHTML = '<div class="settings-host" id="settingsHost"></div>';
    const restore = ctx.bridge.mountSettings?.(container.querySelector('#settingsHost'));
    applyDismissible(container);
    const editMode = container.querySelector('#btnEditAnswerModeOnHome');
    const goHome = () => void ctx.navigate('home', { focus: 'homeAnswerMode' });
    editMode.addEventListener('click', goHome);
    return async () => {
      editMode.removeEventListener('click', goHome);
      if (typeof restore === 'function') await restore();
    };
  },
};
