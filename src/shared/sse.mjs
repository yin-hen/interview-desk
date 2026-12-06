export class LlmStreamError extends Error {}

function parseSseEvent(event) {
  const dataLines = [];
  for (const line of event.split(/\r?\n/)) {
    if (line.startsWith('event:') && line.slice(6).trim() === 'error') {
      throw new LlmStreamError('模型服务报告错误');
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  const data = dataLines.join('\n').trim();
  if (!data) return {};
  if (data === '[DONE]') return { done: true };

  let payload;
  try {
    payload = JSON.parse(data);
  } catch (error) {
    throw new LlmStreamError('模型返回了无法解析的流式数据', { cause: error });
  }
  if (payload?.error != null) throw new LlmStreamError('模型服务报告错误');
  const choice = payload?.choices?.[0];
  const finishReason = choice?.finish_reason;
  if (finishReason === 'length') throw new LlmStreamError('模型达到输出长度上限');
  if (finishReason === 'content_filter') throw new LlmStreamError('模型输出被内容过滤器中止');
  if (finishReason && finishReason !== 'stop') {
    throw new LlmStreamError('模型在返回完整答案前结束');
  }
  const content = choice?.delta?.content;
  const text = Array.isArray(content)
    ? content.map((item) => item?.text || item?.content || '').filter((item) => typeof item === 'string').join('')
    : typeof content === 'string' ? content : '';
  return { text, finished: finishReason === 'stop' };
}

export function createSseParser(onDelta) {
  let buffer = '';
  let full = '';
  let done = false;
  let finished = false;

  function consume(event) {
    const result = parseSseEvent(event);
    done ||= result.done === true;
    finished ||= result.finished === true;
    if (result.text) {
      full += result.text;
      onDelta?.(result.text);
    }
  }

  return {
    get done() { return done; },
    push(chunkText) {
      if (done) return;
      buffer += chunkText;
      let match;
      while (!done && (match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const event = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        consume(event);
      }
    },
    flush() {
      if (!done && buffer.trim()) consume(buffer);
      buffer = '';
      if (!done && !finished) throw new LlmStreamError('模型回答提前中断，未收到完成信号');
      if (!full.trim()) throw new LlmStreamError('模型没有返回答案正文');
      return full;
    },
  };
}
