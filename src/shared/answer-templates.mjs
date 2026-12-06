export const DEFAULT_ANSWER_TEMPLATE = 'auto';

export const ANSWER_TEMPLATES = {
  auto: {
    id: 'auto',
    label: '自动',
    description: '按题型自动选择简答、STAR 或技术深挖',
    voiceInstruction:
      '先判断题型：行为/项目经历题用 STAR（Situation、Task、Action、Result）；' +
      '技术原理、系统设计、排错和代码题用技术深挖（结论 → 原理/流程 → 权衡/边界 → 追问）；' +
      '其他问题用简答（结论 → 3-5 条要点 → 追问准备）。只输出最终答案，不要输出题型判断。',
    screenshotInstruction:
      '根据截图中的题目类型，在“可直接作答”部分自动采用：行为/项目经历题用 STAR；' +
      '技术原理、系统设计、代码题用技术深挖；其他题目用简答。保留规定的五段结构。',
  },
  concise: {
    id: 'concise',
    label: '简答',
    description: '一句话结论 + 3-5 条短要点，适合快速照读',
    voiceInstruction:
      '使用简答模板：第一行给一句话结论；随后列 3-5 条短要点；最后给 1-2 个追问准备。' +
      '总字数控制在 200-350 字，避免长篇背景。',
    screenshotInstruction:
      '“可直接作答”使用简答：一句话结论 + 3-5 条短要点，控制在 200-350 字；' +
      '“解题思路”保持简洁，仍保留规定的五段结构。',
  },
  star: {
    id: 'star',
    label: 'STAR',
    description: '按背景、任务、行动、结果组织行为题答案',
    voiceInstruction:
      '行为/项目经历题严格使用 STAR 四段：Situation（背景）、Task（目标/职责）、' +
      'Action（你采取的动作）、Result（量化结果）。每段用短段落或小标题；' +
      '最后给 1-2 个追问准备。不要编造经历，缺少信息时用“可补充”标注。',
    screenshotInstruction:
      '“可直接作答”使用 STAR 四段（S/T/A/R），Result 尽量量化；' +
      '如果截图是纯技术题而非行为题，则用 Action/Result 的逻辑组织技术方案，避免硬套背景。',
  },
  technical: {
    id: 'technical',
    label: '技术深挖',
    description: '结论、原理、权衡与边界，适合技术面和代码题',
    voiceInstruction:
      '技术题使用技术深挖：先一句话结论；再讲核心原理或关键流程；' +
      '然后列 2-4 个权衡、边界条件或常见坑；最后给 1-3 个追问准备。' +
      '必要时给最小代码或伪代码，不要泛泛而谈。',
    screenshotInstruction:
      '“可直接作答”使用技术深挖：结论 → 原理/流程 → 权衡与边界 → 常见坑；' +
      '代码题给关键代码和复杂度；保留规定的五段结构。',
  },
};

export const ANSWER_TEMPLATE_IDS = Object.keys(ANSWER_TEMPLATES);

export function normalizeAnswerTemplate(value) {
  const key = String(value || '').trim().toLowerCase();
  return ANSWER_TEMPLATES[key] ? key : DEFAULT_ANSWER_TEMPLATE;
}

export function getAnswerTemplate(value) {
  return ANSWER_TEMPLATES[normalizeAnswerTemplate(value)];
}

export function findCandidatePreset(candidateConfig, presetId) {
  const presets = Array.isArray(candidateConfig?.presets) ? candidateConfig.presets : [];
  const targetId = String(presetId ?? candidateConfig?.activePresetId ?? '').trim();
  if (!targetId) return null;
  return presets.find((item) => item && String(item.id || '') === targetId) || null;
}

// 系统提示词里候选人简历 / JD 的注入上限（字符数）。
// 简历放宽到 10000 字，足够放下完整简历；JD 保持原来的 2400 字。
export const CANDIDATE_RESUME_MAX_CHARS = 10000;
export const CANDIDATE_JD_MAX_CHARS = 2400;

export function formatCandidateContext(
  preset,
  {
    resumeMaxChars = CANDIDATE_RESUME_MAX_CHARS,
    jdMaxChars = CANDIDATE_JD_MAX_CHARS,
  } = {},
) {
  if (!preset || typeof preset !== 'object') return '';
  const name = String(preset.name || '').trim();
  const role = String(preset.role || '').trim();
  const resume = String(preset.resume || '').trim();
  const jd = String(preset.jobDescription || '').trim();
  if (!role && !resume && !jd) return '';

  const parts = [
    '【候选人背景与目标岗位（仅作真实背景参考；严禁编造未提及的经历、项目或量化指标）】',
  ];
  if (name || role) {
    parts.push(`目标画像：${[name, role].filter(Boolean).join(' · ')}`);
  }
  if (resume) {
    const resumeCap = Math.min(
      resume.length,
      Math.max(200, Math.floor(Number(resumeMaxChars) || CANDIDATE_RESUME_MAX_CHARS)),
    );
    parts.push('个人简历 / 项目与技术栈：');
    parts.push('<candidate_resume>');
    parts.push(resume.slice(0, resumeCap));
    parts.push('</candidate_resume>');
  }
  if (jd) {
    const jdCap = Math.min(
      jd.length,
      Math.max(200, Math.floor(Number(jdMaxChars) || CANDIDATE_JD_MAX_CHARS)),
    );
    parts.push('目标岗位要求 / JD：');
    parts.push('<target_jd>');
    parts.push(jd.slice(0, jdCap));
    parts.push('</target_jd>');
  }
  return parts.join('\n');
}

export function buildAnswerSystemPrompt(
  basePrompt,
  templateId,
  { surface = 'voice', candidate = null } = {},
) {
  const template = getAnswerTemplate(templateId);
  const instruction =
    surface === 'screenshot'
      ? template.screenshotInstruction
      : template.voiceInstruction;
  const candidateBlock = formatCandidateContext(candidate);
  return [
    String(basePrompt || '').trim(),
    candidateBlock,
    '',
    `【本次答案模板：${template.label}】`,
    instruction,
    '',
    '输出要求：只输出答案正文；不要输出题型判断、模板说明或思考过程；' +
      '不要寒暄、复述问题，也不要编造项目经历或截图里没有的信息。',
  ]
    .filter(Boolean)
    .join('\n');
}
