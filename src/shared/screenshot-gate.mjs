const QUESTION_MARK_RE = /[?？]/g;
const INTERROGATIVE_RE =
  /(什么|为什么|为何|怎么|怎样|如何|是否|能否|可否|能不能|可不可以|有没有|有哪些|哪个|哪些|哪一|多少|多久|多大|几种|何时|哪里|哪儿|谁|区别|差异|原理|为什么|执行顺序|输出结果)/g;
const REQUEST_RE =
  /(请(?:你)?(?:简单|具体|详细|重点)?(?:说|讲|聊|谈|介绍|解释|描述|分析|设计|实现|写|手写|举例|比较|判断|说明|列举|回答)|麻烦(?:你)?(?:说|讲|介绍|解释|描述|分析|设计|实现|写|比较|说明|回答)|简单说说|具体说说|详细说说|说说|讲讲|聊聊|谈谈|介绍一下|解释一下|描述一下|分析一下|设计一下|实现一下|写一下|比较一下|说明一下|列举一下|写一个|实现一个|设计一个|回答一下)/g;
const TASK_FRAME_RE =
  /(给定|已知|假设|输入描述|输出描述|输入格式|输出格式|示例\s*\d*|约束|数据范围|要求|请根据|返回|计算|求值|证明|判断以下|阅读以下|观察以下)/g;
const REQUEST_LINE_RE = new RegExp(REQUEST_RE.source);
const INTERROGATIVE_LINE_RE = new RegExp(INTERROGATIVE_RE.source);
const TASK_FRAME_LINE_RE = new RegExp(TASK_FRAME_RE.source);
const INTERVIEW_RE =
  /(面试题|笔试题|面试|笔试|在线编程|在线笔试|机试题|题库|试卷|考试|答题|题目描述|题干|候选人|面试官|岗位|简历|项目经历|项目经验|技术栈|职业规划|行为面试|技术面|HR面|难点|亮点)/g;
const CODING_RE =
  /(JVM|Java|JavaScript|TypeScript|Python|Redis|MySQL|SQL|Promise|async|await|事件循环|垃圾回收|GC|线程|进程|缓存|消息队列|数据库|索引|事务|算法|数据结构|数组|链表|二叉树|字符串|动态规划|排序|递归|栈|队列|哈希表|复杂度|时间复杂度|空间复杂度|函数签名|class\s+Solution|function\s+\w+|def\s+\w+|public\s+static|#include|SELECT\s+)/gi;
const OPTION_LINE_RE = /^\s*[A-HＡ-Ｈa-h][.、:：)）]\s+\S+/gm;
const CODE_LINE_RE =
  /(^\s*(?:const|let|var|function|class|def|import|from|public|private|protected|static|if|for|while|return|SELECT|INSERT|UPDATE)\b|[{};]\s*$|=>|::|<\/?[a-z][\w-]*>)/gim;
const UI_LABEL_RE =
  /(设置|偏好设置|账户|账号|登录|注册|退出登录|首页|消息|通讯录|联系人|文件|编辑|视图|帮助|关于|版本|更新|下载|安装|保存|取消|确定|关闭|搜索|筛选|排序|刷新|加载中|网络错误|无数据|暂无|欢迎|个人中心|订单|购物车|支付|余额|简历|岗位|公司|聊天|会议|日历|邮件|文档|表格|幻灯片|终端|输出|调试控制台|问题|端口|扩展|插件|主题|语言|通知|隐私|安全|权限|麦克风|扬声器|摄像头|分辨率|全屏|窗口|最小化|最大化|还原|新建|删除|分享|更多|返回|上一页|下一页|提交|重试|登录中|连接中)/g;

function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function countMatches(text, pattern) {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

function countQuestionLines(lines) {
  return lines.filter(
    (line) =>
      /[?？]\s*$/.test(line) ||
      REQUEST_LINE_RE.test(line) ||
      INTERROGATIVE_LINE_RE.test(line) ||
      TASK_FRAME_LINE_RE.test(line),
  ).length;
}

export function classifyScreenshotText(text, { lines = [] } = {}) {
  const normalized = normalizeText(text);
  const sourceLines = (
    Array.isArray(lines) && lines.length
      ? lines.map((line) => String(line?.text ?? line ?? '')).filter(Boolean)
      : normalized.split('\n')
  ).map((line) => line.trim()).filter(Boolean);

  if (!normalized) {
    return {
      status: 'uncertain',
      reason: 'empty-text',
      score: 0,
      signals: {
        questionMarks: 0,
        questionLines: 0,
        interrogatives: 0,
        requests: 0,
        taskFrames: 0,
        interview: 0,
        coding: 0,
        options: 0,
        codeLines: 0,
        uiLabels: 0,
      },
    };
  }

  const signals = {
    questionMarks: countMatches(normalized, QUESTION_MARK_RE),
    questionLines: countQuestionLines(sourceLines),
    interrogatives: countMatches(normalized, INTERROGATIVE_RE),
    requests: countMatches(normalized, REQUEST_RE),
    taskFrames: countMatches(normalized, TASK_FRAME_RE),
    interview: countMatches(normalized, INTERVIEW_RE),
    coding: countMatches(normalized, CODING_RE),
    options: countMatches(normalized, OPTION_LINE_RE),
    codeLines: countMatches(normalized, CODE_LINE_RE),
    uiLabels: countMatches(normalized, UI_LABEL_RE),
  };

  const questionScore =
    Math.min(2, signals.questionMarks) * 4 +
    Math.min(3, signals.questionLines) * 2 +
    Math.min(3, signals.interrogatives) * 2 +
    Math.min(2, signals.requests) * 5 +
    Math.min(2, signals.taskFrames) * 5 +
    Math.min(2, signals.interview) * 3 +
    Math.min(3, signals.coding) * 1.5 +
    (signals.options >= 2 ? 4 : 0);
  const uiScore = Math.min(10, signals.uiLabels) * 1.5;
  const compactLength = normalized.replace(/\s+/g, '').length;

  if (
    questionScore >= 8 &&
    (signals.interview > 0 ||
      signals.coding > 0 ||
      signals.options >= 2 ||
      signals.questionMarks > 0 ||
      signals.requests > 0 ||
      signals.taskFrames > 0)
  ) {
    return {
      status: 'question',
      reason: 'detected-question',
      score: questionScore,
      signals,
    };
  }

  if (questionScore >= 12) {
    return {
      status: 'question',
      reason: 'strong-question-signals',
      score: questionScore,
      signals,
    };
  }

  if (compactLength < 10 && questionScore < 4) {
    return {
      status: 'not-question',
      reason: 'too-short',
      score: questionScore,
      signals,
    };
  }

  if (
    uiScore >= 4 &&
    questionScore < 6 &&
    signals.interview === 0 &&
    signals.coding === 0
  ) {
    return {
      status: 'not-question',
      reason: 'ui-or-non-question',
      score: questionScore,
      signals,
    };
  }

  if (uiScore >= 3 && questionScore < 3) {
    return {
      status: 'not-question',
      reason: 'ui-labels-dominate',
      score: questionScore,
      signals,
    };
  }

  return {
    status: 'uncertain',
    reason: 'uncertain',
    score: questionScore,
    signals,
  };
}

export function evaluateScreenshotGate(
  text,
  { enabled = true, mode = 'ocr', lines = [] } = {},
) {
  const classification = classifyScreenshotText(text, { lines });
  if (enabled === false) {
    return {
      ...classification,
      enabled: false,
      allowed: true,
      status: 'disabled',
      reason: 'gate-disabled',
      mode,
    };
  }
  return {
    ...classification,
    enabled: true,
    allowed: classification.status !== 'not-question',
    mode,
  };
}
