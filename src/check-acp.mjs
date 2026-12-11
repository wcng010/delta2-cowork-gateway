import { loadConfig } from './config.mjs';
import { AcpClient } from './acp.mjs';

// Handshake only: no session, no model prompt, no project edits.
const client = new AcpClient(loadConfig());
try {
  const info = await client.initialize();
  console.log(JSON.stringify({ protocolVersion: info.protocolVersion, agentInfo: info.agentInfo,
    authMethods: info.authMethods?.map(m => ({ id: m.id, name: m.name })),
    agentCapabilities: info.agentCapabilities }, null, 2));
} catch (error) {
  console.error(`${error.code || 'error'}: ${error.message}`);
  process.exitCode = 1;
} finally { await client.close(); }
