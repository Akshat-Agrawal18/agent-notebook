// Stand-in model server speaking both wire formats, so tests never call or pay a real provider.
import { createServer } from 'node:http';

export async function startMock(reply = () => 'mock answer') {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; } // uploads are not JSON
    seen.push({ url: req.url, headers: req.headers, body });
    const sse = (events) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of events) res.write(`${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`);
      res.end();
    };
    const out = await reply(body, req.url, seen.length);
    if (out?.json) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(out.json)); }
    if (out?.status) { res.writeHead(out.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: out.message } })); }
    const text = String(out);
    const part = out?.fn ? { functionCall: out.fn } : { text };
    if (req.url.includes('/messages/count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":10}'); }
    if (req.url.includes('/messages')) {
      return sse([
        { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 40, cache_read_input_tokens: 8, output_tokens: 1 } } },
        ...(out?.fn ? [
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${seen.length}`, name: out.fn.name, input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(out.fn.args) } },
        ] : [
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        ]),
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: out?.fn ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } },
        { type: 'message_stop' },
      ]);
    }
    if (req.url.includes('/chat/completions')) {
      return sse([
        { id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
        { id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'c', object: 'chat.completion.chunk', model: body.model, choices: [], usage: { prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 } },
      ]);
    }
    if (req.url.includes('/responses')) {
      const item = { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
      const response = { id: 'r1', object: 'response', status: 'completed', model: body.model, output: [item], usage: { input_tokens: 21, input_tokens_details: { cached_tokens: 0 }, output_tokens: 4, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 25 } };
      return sse([
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'm1', part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'm1', delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ]);
    }
    if (req.url.includes(':streamGenerateContent') || req.url.includes(':generateContent')) {
      const chunk = { candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 } };
      if (req.url.includes(':generateContent')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(chunk)); }
      return sse([chunk]);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
