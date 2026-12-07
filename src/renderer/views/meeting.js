// 面试会议：把悬浮窗的转写 / 答案面板与底部操作栏搬进工作台，做成大屏镜像。
// 渲染逻辑仍在 app.js（通过 ctx.bridge.mountMeeting），这里只负责页面骨架与还原。
export default {
  id: 'meeting',
  title: '面试会议',
  styles: ['views/meeting.css'],

  mount(container, ctx) {
    container.innerHTML = `
      <div class="meeting-note">
        <span>大屏镜像：与悬浮窗共用同一份转写与答案。面试时建议把悬浮窗留在屏幕一角，这里用来复盘或旁观。可在主页或悬浮窗「面试设置」调整收音、画像和回答模式。</span>
        <button class="ws-btn" type="button" data-meeting-action="overlay">显示悬浮窗</button>
      </div>
      <div class="meeting-host" id="meetingHost"></div>`;

    const host = container.querySelector('#meetingHost');
    const restore = ctx.bridge.mountMeeting?.(host);
    container
      .querySelector('[data-meeting-action="overlay"]')
      .addEventListener('click', () => ctx.openOverlay());

    return () => {
      if (typeof restore === 'function') restore();
    };
  },
};
