export const PRACTICE_SAMPLE_RATE = 16000;
export const PRACTICE_MAX_SECONDS = 90;
export const PRACTICE_MAX_ANSWER = 6000;

export function selectPracticeQuestions(entries) {
  const seen = new Set();
  const questions = [];
  for (const entry of entries) {
    const text = String(entry.question || '').trim();
    const key = text.toLowerCase().replace(/\s+/g, ' ');
    if (!entry.id || !text || entry.status !== 'ok' || seen.has(key)) continue;
    seen.add(key);
    questions.push({ id: entry.id, text, type: entry.source === 'screenshot' ? '截图题' : '' });
    if (questions.length === 5) break;
  }
  return questions;
}
