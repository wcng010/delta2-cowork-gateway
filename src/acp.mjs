import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export class GatewayError extends Error {
  constructor(message, status = 502, code = 'acp_error') {
    super(message); this.status = status; this.code = code;
  }
}

// One process per API request. No shared ACP context and no automatic task retries.
export class AcpClient {
  constructor(config, { onUpdate = () => {}, onPermission = async () => null } = {}) {
    this.config = config;
    this.onUpdate = onUpdate;
    this.onPermission = onPermission;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = '';
    this.closed = false;
    this.cancelled = false;
    const agentEnv = { ...process.env };
    delete agentEnv.GATEWAY_API_KEY;
    this.child = spawn(config.command, config.args, {
      cwd: config.workspace, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: agentEnv,
      detached: process.platform !== 'win32',
    });
    this.exited = new Promise(resolve => this.child.once('close', resolve));
    const decoder = new StringDecoder('utf8');
    this.child.stdout.on('data', bytes => this.parse(decoder.write(bytes)));
    // Drain stderr without exposing credentials or unbounded diagnostic output.
    this.stderrBytes = 0;
    this.child.stderr.on('data', bytes => { this.stderrBytes += bytes.length; });
    this.child.stdin.on('error', () => this.fail(new GatewayError('ACP stdin closed')));
    this.child.on('error', () => this.fail(new GatewayError('Cannot start ACP executable; check CODELY_COMMAND', 502, 'spawn_failed')));
    this.child.on('close', () => {
      this.closed = true;
      this.fail(new GatewayError('ACP process exited before completing the request', 502, 'agent_exited'));
    });
  }

  fail(error) {
    this.failure ??= error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
  }

  parse(text) {
    this.buffer += text;
    if (Buffer.byteLength(this.buffer) > 8 * 1024 * 1024) {
      this.fail(new GatewayError('ACP frame exceeds 8 MiB', 502, 'protocol_error'));
      this.kill('SIGTERM'); return;
    }
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); }
      catch { this.fail(new GatewayError('Non-JSON output on ACP stdout', 502, 'protocol_error')); this.kill('SIGTERM'); return; }
      if (message?.jsonrpc !== '2.0' || typeof message !== 'object') {
        this.fail(new GatewayError('Invalid ACP envelope', 502, 'protocol_error')); return;
      }
      if (message.method) {
        if (Object.hasOwn(message, 'id')) {
          void this.handleRequest(message).catch(() => this.fail(new GatewayError('ACP callback failed')));
        } else if (message.method === 'session/update') {
          try { this.onUpdate(message.params); } catch (error) { this.fail(error); }
        }
      } else {
        const p = this.pending.get(message.id);
        if (!p) continue;
        clearTimeout(p.timer); this.pending.delete(message.id);
        // Upstream messages may contain credentials; return only the numeric RPC code.
        if (message.error) {
          const requiresMessages = /requires the Anthropic Messages API/i.test(String(message.error.message));
          const error = requiresMessages
            ? new GatewayError('Codely model requires Anthropic Messages API. Add --wire-api messages to CODELY_ARGS_JSON in .env and restart the gateway. Delta2 API type remains OpenAI Chat Completions.', 502, 'upstream_wire_api_mismatch')
            : new GatewayError(`ACP request ${p.method} failed (code ${message.error.code})`, 502, 'agent_rpc_error');
          // Retain privately for the opt-in local diagnostic script; never serialize to HTTP.
          Object.defineProperty(error, 'upstream', { value: message.error });
          p.reject(error);
        } else p.resolve(message.result);
      }
    }
  }

  async handleRequest(message) {
    if (message.method !== 'session/request_permission') {
      this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client capability not supported' } });
      return;
    }
    let optionId = null;
    if (!this.cancelled) optionId = await this.onPermission(message.params);
    const outcome = this.cancelled || optionId === null
      ? { outcome: 'cancelled' }
      : { outcome: 'selected', optionId };
    this.send({ jsonrpc: '2.0', id: message.id, result: { outcome } });
  }

  send(message) {
    if (!this.closed && !this.child.stdin.destroyed) this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  call(method, params, timeoutMs = this.config.startupTimeoutMs) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed || this.cancelled) return Promise.reject(new GatewayError('ACP request cancelled', 499, 'cancelled'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new GatewayError(`ACP ${method} timed out; execution state must be checked before retry`, 504, 'agent_timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async initialize() {
    const result = await this.call('initialize', {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'delta2-cowork-gateway', version: '0.1.0' },
    });
    if (result?.protocolVersion !== 1) throw new GatewayError('Agent does not support ACP v1', 502, 'protocol_version');
    return result;
  }

  async newSession() {
    const result = await this.call('session/new', { cwd: this.config.workspace, mcpServers: [] });
    if (typeof result?.sessionId !== 'string' || !result.sessionId) throw new GatewayError('Agent returned no session ID');
    this.sessionId = result.sessionId;
    return result;
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    if (this.sessionId) this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
    this.fail(new GatewayError('Request cancelled; inspect any partial changes', 499, 'cancelled'));
  }

  kill(signal) {
    if (!this.child.pid) return;
    try {
      if (process.platform === 'win32') this.child.kill(signal);
      else process.kill(-this.child.pid, signal);
    } catch (e) { if (e.code !== 'ESRCH') throw e; }
  }

  async close() {
    this.cancel();
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    if (!this.closed) await Promise.race([this.exited, pause(this.config.cancelGraceMs)]);
    // Kill remaining group members even if the parent exited during cancellation.
    this.kill('SIGTERM');
    await pause(Math.min(this.config.cancelGraceMs, 200));
    this.kill('SIGKILL');
    if (!this.closed) await Promise.race([this.exited, pause(1000)]);
  }
}
