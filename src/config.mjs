import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function loadConfig(env = process.env) {
  const integer = (name, fallback, min = 1) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`Invalid ${name}`);
    return value;
  };
  const apiKey = env.GATEWAY_API_KEY;
  if (!apiKey || apiKey.length < 24 || apiKey.startsWith('replace-')) {
    throw new Error('Set GATEWAY_API_KEY to a random token of at least 24 characters');
  }
  if (!env.WORKSPACE || !isAbsolute(env.WORKSPACE)) throw new Error('WORKSPACE must be absolute');
  const workspace = realpathSync(env.WORKSPACE);
  if (!statSync(workspace).isDirectory()) throw new Error('WORKSPACE must be a directory');
  const args = JSON.parse(env.CODELY_ARGS_JSON ?? '["--experimental-acp","--approval-mode","plan","--path-policy","strict","--telemetry=false","--no-upm","--agents=false"]');
  if (!Array.isArray(args) || args.some(v => typeof v !== 'string')) throw new Error('CODELY_ARGS_JSON must be a string array');
  const permissionPolicy = env.PERMISSION_POLICY ?? 'deny';
  if (!['deny', 'manual'].includes(permissionPolicy)) throw new Error('PERMISSION_POLICY must be deny or manual');
  const toolsPolicy = env.DELTA_TOOLS_POLICY ?? 'reject';
  if (!['reject', 'ignore'].includes(toolsPolicy)) throw new Error('DELTA_TOOLS_POLICY must be reject or ignore');
  return {
    apiKey, workspace, args, permissionPolicy, toolsPolicy,
    command: env.CODELY_COMMAND || 'codely',
    host: env.HOST || '127.0.0.1', port: integer('PORT', 8787, 0),
    model: env.MODEL_ID || 'tuanjie-cowork',
    startupTimeoutMs: integer('STARTUP_TIMEOUT_MS', 30000),
    runTimeoutMs: integer('RUN_TIMEOUT_MS', 300000),
    permissionTimeoutMs: integer('PERMISSION_TIMEOUT_MS', 60000),
    cancelGraceMs: integer('CANCEL_GRACE_MS', 1500),
    maxConcurrentRuns: integer('MAX_CONCURRENT_RUNS', 1),
    maxBodyBytes: integer('MAX_BODY_BYTES', 1048576),
    maxOutputBytes: integer('MAX_OUTPUT_BYTES', 4194304),
  };
}
