import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.join(__dirname, 'apps', 'api');
const webDir = path.join(__dirname, 'apps', 'web');
const buildIdPath = path.join(webDir, '.next', 'BUILD_ID');

const requireFromApi = createRequire(path.join(apiDir, 'package.json'));
const requireFromWeb = createRequire(path.join(webDir, 'package.json'));

// Load the first available env file without overwriting platform-injected variables.
// Persistent ~/staging/shared/.env.staging survives Hostinger auto-deploys cleanly.
const dotenv = requireFromApi('dotenv');
const envCandidates = [
  process.env.ENV_FILE?.trim(),
  path.join(apiDir, '.env'),
  path.join(__dirname, '.env.staging'),
  path.join(os.homedir(), 'staging', 'shared', '.env.staging'),
  path.join(os.homedir(), 'staging', 'shared', 'api.env'),
].filter(Boolean);
const selectedEnvFile = envCandidates.find((candidate) => existsSync(candidate));
if (selectedEnvFile) {
  dotenv.config({ path: selectedEnvFile, override: false });
  console.log(`[config] Loaded environment defaults from ${path.basename(selectedEnvFile)}`);
}

if (!existsSync(buildIdPath)) {
  throw new Error(
    `Missing prebuilt Next.js output at ${buildIdPath}. Build apps/web off-server before starting server.mjs.`,
  );
}

const express = requireFromApi('express');
const next = requireFromWeb('next');
const { attachApiRoutes, closeMysqlPool, validateProductionConfig } =
  await import('./apps/api/dist/apps/api/src/index.js');

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const config = validateProductionConfig(process.env);
for (const warning of config.warnings) console.warn('[config]', warning);

const nextApp = next({ dev: false, dir: webDir });
await nextApp.prepare();
const handle = nextApp.getRequestHandler();

const serverApp = express();
attachApiRoutes(serverApp, config);
serverApp.use((request, response) => handle(request, response));

const server = serverApp.listen(port, () => {
  console.log(`Restaurant ERP unified server listening on port ${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    server.close(() => {
      Promise.allSettled([nextApp.close?.(), closeMysqlPool()]).finally(() => process.exit(0));
    });
  });
}
