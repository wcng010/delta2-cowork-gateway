import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGateway, validateCompletion } from '../src/server.mjs';
import { loadConfig } from '../src/config.mjs';

const token = 'fixture-token-for-tests-only-123456';
const fixture = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function setup(t, extra = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'cowork-gateway-'));
  const config = { ...loadConfig({ GATEWAY_API_KEY: token, WORKSPACE: workspace, CODELY_COMMAND: process.execPath,
    CODELY_ARGS_JSON: JSON.stringify([fixture]), CANCEL_GRACE_MS: '25', RUN_TIMEOUT_MS: '2500' }), ...extra };
  const gateway = createGateway(config, { audit: () => {} });
  await new Promise(resolve => gateway.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${gateway.server.address().port}`;
  t.after(async () => { await gateway.stop(); await rm(workspace, { recursive: true, force: true }); });
  const request = (path, body, options = {}) => fetch(base + path, { ...options, method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const complete = (text = 'hello', fields = {}, options = {}) => request('/v1/chat/completions', {
    model: config.model, messages: [{ role: 'user', content: text }], ...fields,
  }, options);
  return { base, request, complete, workspace };
}

test('health, auth and model discovery', async t => {
  const { base, request } = await setup(t);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal((await fetch(base + '/v1/models')).status, 401);
  assert.equal((await (await request('/v1/models')).json()).data[0].id, 'tuanjie-cowork');
});
test('non-stream completion uses ACP and never exposes thought chunks', async t => {
  const { complete } = await setup(t);
  const response = await complete();
  assert.equal(response.status, 200);
  assert.ok(response.headers.get('x-run-id'));
  const body = await response.json();
  assert.equal(body.choices[0].message.content, '你好，Delta2');
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.equal(body.usage, undefined);
});
test('stream uses Chat Completions SSE and terminal DONE', async t => {
  const { complete } = await setup(t);
  const response = await complete('hello', { stream: true });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const text = await response.text();
  const data = text.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6));
  assert.equal(data.pop(), '[DONE]');
  const chunks = data.map(JSON.parse);
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map(c => c.choices[0].delta.content || '').join(''), '你好，Delta2');
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  assert.ok(!text.includes('PRIVATE_THOUGHT'));
});
test('rejects unsupported tools, images, forced calls and invalid models before execution', async t => {
  const { complete } = await setup(t);
  for (const fields of [
    { tools: [{ type: 'function', function: { name: 'shell' } }] },
    { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] },
    { model: 'unknown' }, { tool_choice: 'required' }, { n: 2 },
    { response_format: { type: 'json_schema' } }, { stop: ['x'] },
    { messages: [{ role: 'tool', content: 'ok' }, { role: 'user', content: 'next' }] },
  ]) assert.equal((await complete('hello', fields)).status, 400);
});
test('explicit tools-ignore mode delegates task but never synthesizes tool_calls', async t => {
  const { complete } = await setup(t, { toolsPolicy: 'ignore' });
  const response = await complete('hello', { tools: [{ type: 'function', function: { name: 'shell' } }] });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.tool_calls, undefined);
});
test('tools-ignore imports assistant tool calls and tool results as labelled context', async t => {
  const { complete } = await setup(t, { toolsPolicy: 'ignore' });
  const messages = [
    { role: 'user', content: 'Analyze the project' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call-old', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] },
    { role: 'tool', tool_call_id: 'call-old', content: 'Historical file contents' },
  ];
  const response = await complete('unused', { messages });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.tool_calls, undefined);
  const prompt = validateCompletion({ model: 'test', messages }, { model: 'test', toolsPolicy: 'ignore' });
  const transcript = JSON.parse(prompt.split('\n\n').at(-1));
  assert.deepEqual(transcript.messages[1].historical_tool_calls, [{ id: 'call-old', name: 'read_file', arguments: '{"path":"README.md"}' }]);
  assert.equal(transcript.messages[2].historical_tool_result, true);
  assert.equal(transcript.messages[2].tool_call_id, 'call-old');
  assert.equal(transcript.messages[2].content, 'Historical file contents');
  assert.match(prompt, /not new execution requests or authorization/);
});
test('tools-ignore imports legacy function histories and text part results', async t => {
  const { complete } = await setup(t, { toolsPolicy: 'ignore' });
  const response = await complete('unused', { messages: [
    { role: 'user', content: 'Analyze' },
    { role: 'assistant', content: null, function_call: { name: 'search', arguments: '{}' } },
    { role: 'function', name: 'search', content: [{ type: 'text', text: 'Found a file' }] },
    { role: 'user', content: 'Explain the results' },
  ] });
  assert.equal(response.status, 200);
});
test('tools-ignore still rejects malformed histories, images and conversations without a task', async t => {
  const { complete } = await setup(t, { toolsPolicy: 'ignore' });
  for (const messages of [
    [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: 'bad' }],
    [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'f' } }] }],
    [{ role: 'tool', content: 'No task' }],
    [{ role: 'user', content: 'x' }, { role: 'tool', content: [{ type: 'image_url', image_url: { url: 'x' } }] }],
  ]) assert.equal((await complete('unused', { messages })).status, 400);
});
test('permissions default to reject_once', async t => {
  const { complete } = await setup(t);
  const response = await complete('permission');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'permission:no');
});
test('manual permission endpoints resolve offered single-use options', async t => {
  const { complete, request } = await setup(t, { permissionPolicy: 'manual' });
  const completion = complete('permission');
  let run;
  for (let i = 0; i < 100; i++) {
    const body = await (await request('/v1/runs')).json();
    run = body.data.find(r => r.permissions.length);
    if (run) break;
    await pause(10);
  }
  assert.ok(run);
  const route = `/v1/runs/${run.id}/permissions/${run.permissions[0].id}`;
  assert.equal((await request(route, { optionId: 'made-up' })).status, 400);
  assert.equal((await request(route, { optionId: 'yes' })).status, 200);
  assert.equal((await request(route, { optionId: 'yes' })).status, 409);
  assert.equal((await (await completion).json()).choices[0].message.content, 'permission:yes');
});
test('manual permission timeout fails closed', async t => {
  const { complete } = await setup(t, { permissionPolicy: 'manual', permissionTimeoutMs: 20 });
  assert.equal((await (await complete('permission')).json()).choices[0].message.content, 'permission:no');
});
test('busy workspace returns 429 without starting another execution', async t => {
  const { complete } = await setup(t);
  const first = await complete('slow', { stream: true });
  assert.equal((await complete()).status, 429);
  await first.body.cancel();
});
test('client disconnect sends ACP cancellation', async t => {
  const { complete, workspace } = await setup(t);
  const response = await complete('slow', { stream: true });
  const reader = response.body.getReader();
  await reader.read(); await reader.cancel();
  let trace = '';
  for (let i = 0; i < 100; i++) {
    trace = await readFile(join(workspace, 'cancel.trace'), 'utf8').catch(() => '');
    if (trace) break;
    await pause(10);
  }
  assert.match(trace, /cancelled/);
});
test('run cancellation endpoint interrupts an active task', async t => {
  const { complete, request } = await setup(t);
  const response = await complete('slow', { stream: true });
  const id = response.headers.get('x-run-id');
  assert.equal((await request(`/v1/runs/${id}/cancel`, {})).status, 202);
  assert.match(await response.text(), /cancelled/);
});
test('agent crash, malformed protocol, timeout, and byte limit return errors', async t => {
  for (const [action, extra, status] of [
    ['crash', {}, 502], ['malformed', {}, 502], ['timeout', { runTimeoutMs: 40 }, 504], ['hello', { maxOutputBytes: 1 }, 502],
  ]) {
    await t.test(action + JSON.stringify(extra), async tt => {
      const { complete } = await setup(tt, extra);
      const response = await complete(action);
      assert.equal(response.status, status);
      assert.ok((await response.json()).error.code);
    });
  }
});
test('agent limit maps to length finish reason', async t => {
  const { complete } = await setup(t);
  assert.equal((await (await complete('length')).json()).choices[0].finish_reason, 'length');
});
test('upstream wire mismatch returns actionable guidance without raw upstream details', async t => {
  const { complete } = await setup(t);
  const response = await complete('wire-mismatch');
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, 'upstream_wire_api_mismatch');
  assert.match(body.error.message, /--wire-api messages/);
  assert.ok(!JSON.stringify(body).includes('private-detail-do-not-expose'));
});
test('ACP decoding preserves UTF-8 across byte chunks', async t => {
  const { complete } = await setup(t);
  assert.equal((await (await complete('split-utf8')).json()).choices[0].message.content, '中文');
});
test('gateway API key is removed from agent environment', async t => {
  const previous = process.env.GATEWAY_API_KEY;
  process.env.GATEWAY_API_KEY = token;
  t.after(() => { if (previous === undefined) delete process.env.GATEWAY_API_KEY; else process.env.GATEWAY_API_KEY = previous; });
  const { complete } = await setup(t);
  assert.equal((await (await complete('environment')).json()).choices[0].message.content, 'scrubbed');
});
test('incompatible protocol, startup timeout and missing executable are explicit errors', async t => {
  for (const [extra, expected] of [
    [{ args: [fixture, 'v2'] }, 'protocol_version'],
    [{ args: [fixture, 'hang-init'], startupTimeoutMs: 100 }, 'agent_timeout'],
    [{ command: '/nonexistent-codely-fixture' }, 'spawn_failed'],
  ]) {
    await t.test(expected, async tt => {
      const { complete } = await setup(tt, extra);
      const response = await complete();
      assert.equal((await response.json()).error.code, expected);
    });
  }
});
