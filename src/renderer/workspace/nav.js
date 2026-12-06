// 工作台导航配置。
// 增删页面只改这个数组：数组顺序 = 左侧导航顺序 = Alt+数字 的顺序。
// 每个页面是 src/renderer/views/<id>.js 里的一个独立模块（契约见 shell.js 顶部注释）。
export const NAV_ITEMS = [
  {
    id: 'home',
    title: '主页',
    desc: '面试窗口启动、场次选择与录音保留',
    icon: '<path d="M4 11.5 12 4l8 7.5" /><path d="M6.5 10.5V20h11v-9.5" /><path d="M10 20v-5h4v5" />',
    load: () => import('../views/home.js'),
  },
  {
    id: 'meeting',
    title: '面试会议',
    desc: '实时转写与答案的大屏镜像；面试时仍建议用悬浮窗',
    icon: '<path d="M9 3h6v11a3 3 0 0 1-6 0z" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8.5 21h7" />',
    load: () => import('../views/meeting.js'),
  },
  {
    id: 'history',
    title: '场次记录',
    desc: '按面试场次复盘问答与录音，一键回放到面试会议',
    icon: '<path d="M4 12a8 8 0 1 0 2.6-5.9" /><path d="M4 4v4h4" /><path d="M12 8v4l3 2" />',
    load: () => import('../views/history.js'),
  },
  {
    id: 'bank',
    title: '题库',
    desc: '题库问答、本地 RAG 文档与检索策略',
    icon: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z" /><path d="M5 17a3 3 0 0 1 3-3h11" /><path d="M9 8h6" />',
    load: () => import('../views/bank.js'),
  },
  {
    id: 'models',
    title: '模型配置',
    desc: '模型预设一键切换，以及 LLM / 语音识别 / 向量 / 视觉的连接与密钥',
    icon: '<path d="M12 3l2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 16.4 6.7 19.1l1-5.8L3.5 9.2l5.9-.9z" />',
    load: () => import('../views/models.js'),
  },
  {
    id: 'settings',
    title: '设置',
    desc: '回答与提示词、画像、语音音频、截图视觉、数据与隐私、窗口与快捷键',
    icon: '<circle cx="12" cy="12" r="3.2" /><path d="M12 3.5v2.2M12 18.3v2.2M4.9 7.6l1.9 1.1M17.2 15.3l1.9 1.1M4.9 16.4l1.9-1.1M17.2 8.7l1.9-1.1" />',
    load: () => import('../views/settings.js'),
  },
  {
    id: 'about',
    title: '关于',
    desc: '版本、项目地址与检查更新',
    icon: '<circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.5" /><path d="M12 7.6v.7" />',
    load: () => import('../views/about.js'),
  },
];
