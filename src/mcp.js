// src/mcp.js — MCP server entry
// runs as stdio (npm run mcp) or mounts at /mcp on the proxy (streamable HTTP).
// the full tool set lives in src/mcp-server/; this file just wires it up and
// keeps the getEngine/destroyEngines surface the proxy imports.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getEngine, destroyEngines } from './mcp-server/engine.js';
import { createMcpServer, runStdio, attachMcpRoutes } from './mcp-server/index.js';

export { getEngine, destroyEngines, createMcpServer, runStdio, attachMcpRoutes };

// CLI: node src/mcp.js → stdio mode; compare full paths, not basenames
const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();
if (isMain) {
  runStdio().catch((e) => {
    console.error('mcp stdio failed:', e);
    process.exit(1);
  });
}
