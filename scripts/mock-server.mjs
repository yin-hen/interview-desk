import http from 'node:http';

const port = Number(process.env.MOCK_PORT || 8788);

function sse(res, text) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const pieces = text.match(/.{1,12}/gu) ?? [text];
  let i = 0;
  const timer = setInterval(() => {
    if (i >= pieces.length) {
      res.write('data: [DONE]\n\n');
      res.end();
      clearInterval(timer);
      return;
    }
    const payload = { choices: [{ delta: { content: pieces[i] } }] };
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    i += 1;
  }, 20);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const reqPath = (req.url || '').split('?')[0];
    if (req.method === 'GET' && reqPath === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-4o-mini' }, { id: 'qwen2.5-vl' }, { id: 'whisper-1' }],
        }),
      );
      return;
    }
    if (req.method === 'GET' && (reqPath === '/health' || reqPath === '/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (reqPath === '/v1/chat/completions') {
      console.log(`[mock] chat ${body.length} bytes`);
      sse(res, '这是模拟回答的第一句。\n\n- 要点一\n- 要点二\n\n**结论**：链路正常。');
      return;
    }
    if (reqPath === '/v1/audio/transcriptions' || reqPath === '/inference') {
      console.log(`[mock] asr ${body.length} bytes`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '请做一个自我介绍' }));
      return;
    }
    res.writeHead(404).end('not found');
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock listening on http://127.0.0.1:${port}`);
});
