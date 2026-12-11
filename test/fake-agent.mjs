import readline from 'node:readline';
import { appendFileSync } from 'node:fs';

const line = readline.createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const reply = (id, result) => send({ id, result });
const update = text => send({ method: 'session/update', params: {
  sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
} });
let promptId, permissionAction, pendingTimer;
for await (const raw of line) {
  const m = JSON.parse(raw);
  if (m.method === 'initialize') {
    if (process.argv.includes('hang-init')) continue;
    reply(m.id, { protocolVersion: process.argv.includes('v2') ? 2 : 1, agentCapabilities: {}, agentInfo: { name: 'test-agent' } });
  }
  else if (m.method === 'session/new') reply(m.id, { sessionId: 'fixture-session' });
  else if (m.method === 'session/cancel') {
    appendFileSync('cancel.trace', 'cancelled\n');
    clearTimeout(pendingTimer);
    if (promptId) reply(promptId, { stopReason: 'cancelled' });
    process.exit(0);
  } else if (m.method === 'session/prompt') {
    promptId = m.id;
    const transcript = JSON.parse(m.params.prompt[0].text.split('\n\n').at(-1));
    const action = transcript.messages.at(-1).content;
    if (action === 'wire-mismatch') {
      send({ id: m.id, error: { code: 400, message: '400 litellm.BadRequestError: This model requires the Anthropic Messages API. Call /v1/messages or use a deployment that supports /v1/chat/completions. private-detail-do-not-expose' } });
      continue;
    }
    if (action === 'environment') { update(process.env.GATEWAY_API_KEY ? 'leaked' : 'scrubbed'); reply(m.id, { stopReason: 'end_turn' }); continue; }
    if (action === 'split-utf8') {
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中文' } } } }) + '\n');
      const split = bytes.indexOf(Buffer.from('中文')) + 1;
      process.stdout.write(bytes.subarray(0, split));
      setTimeout(() => { process.stdout.write(bytes.subarray(split)); reply(m.id, { stopReason: 'end_turn' }); }, 10);
      continue;
    }
    if (action === 'crash') process.exit(7);
    if (action === 'malformed') { process.stdout.write('this is not json\n'); continue; }
    if (action === 'timeout') continue;
    if (action === 'slow') { update('started'); pendingTimer = setTimeout(() => { update('done'); reply(m.id, { stopReason: 'end_turn' }); }, 1500); continue; }
    if (action === 'permission') {
      permissionAction = m.id;
      send({ id: 'permission-rpc', method: 'session/request_permission', params: { sessionId: 'fixture-session',
        toolCall: { toolCallId: 'tool-1', title: 'Test operation', kind: 'execute' },
        options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }] } });
      continue;
    }
    send({ method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_THOUGHT' } } } });
    update('你好，'); update('Delta2');
    reply(m.id, { stopReason: action === 'length' ? 'max_tokens' : 'end_turn' });
  } else if (m.id === 'permission-rpc') {
    update(`permission:${m.result.outcome.optionId ?? 'cancelled'}`);
    reply(permissionAction, { stopReason: 'end_turn' });
  }
}
