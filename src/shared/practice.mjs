export const PRACTICE_SAMPLE_RATE = 16000;
export const PRACTICE_MAX_SECONDS = 90;
export const PRACTICE_MAX_ANSWER = 6000;
export const PRACTICE_QUESTION_COUNT = 5;
export const PRACTICE_MAX_DOCUMENTS = 3;
export const PRACTICE_MAX_MATERIAL_CHARS = 6000;
export const PRACTICE_MAX_QUESTION_CHARS = 300;
export const PRACTICE_MAX_SOURCE_CHARS = 220;

export function selectPracticeQuestions(entries) {
  const seen = new Set();
  const questions = [];
  for (const entry of entries) {
    const text = String(entry.question || '').trim();
    const key = text.toLowerCase().replace(/\s+/g, ' ');
    if (!entry.id || !text || entry.status !== 'ok' || seen.has(key)) continue;
    seen.add(key);
    questions.push({ id: entry.id, text, type: entry.source === 'screenshot' ? '截图题' : '' });
    if (questions.length === PRACTICE_QUESTION_COUNT) break;
  }
  return questions;
}
