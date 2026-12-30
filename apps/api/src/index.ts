import 'dotenv/config';
import cookieParser from 'cookie-parser';
import express, { Router, type Express } from 'express';
import helmet from 'helmet';
import { pathToFileURL } from 'node:url';
import { apiErrorHandler, createCorsMiddleware, validateProductionConfig } from './http.js';
import { closeMysqlPool, getMysqlPool } from './db/mysql.js';
import {
  authRouter,
  devicesRouter,
  permissionsRouter,
  rolesRouter,
  usersRouter,
} from './auth/routes.js';
import { syncRouter } from './sync/routes.js';
import { posRouter } from './pos/routes.js';
import { managementRouter } from './management/routes.js';
import { reportsRouter } from './reports/routes.js';
import { expensesRouter } from './reports/expenses.js';

export { closeMysqlPool, validateProductionConfig };

export function createApiRouter(): Router {
  const router = Router();
  router.use('/auth', authRouter);
  router.use('/users', usersRouter);
  router.use('/roles', rolesRouter);
  router.use('/permissions', permissionsRouter);
  router.use('/devices', devicesRouter);
  router.use('/sync', syncRouter);
  router.use('/pos', posRouter);
  router.use('/management', managementRouter);
  router.use('/reports', reportsRouter);
  router.use('/expenses', expensesRouter);
  return router;
}

/**
 * Mounts Express health and /api routes on an Express host app.
 * Middleware (helmet, CORS, JSON parser, cookie parser) is scoped strictly to
 * /health* and /api/* so co-hosted Next.js routes stay unaffected.
 */
export function attachApiRoutes(
  app: Express,
  config = validateProductionConfig(process.env),
): ReturnType<typeof validateProductionConfig> {
  app.disable('x-powered-by');
  if (config.trustProxy !== false) app.set('trust proxy', config.trustProxy);

  const guards = [
    helmet(),
    createCorsMiddleware(config.allowedOrigins),
    express.json({ limit: '2mb' }),
    cookieParser(),
  ];

  const healthApp = Router();
  healthApp.use(...guards);
  healthApp.get('/', (_request, response) =>
    response.json({ status: 'ok', service: 'restaurant-erp-api' }),
  );
  healthApp.get('/database', async (_request, response) => {
    try {
      await getMysqlPool().query('SELECT 1');
      response.json({ status: 'ok', database: 'mysql' });
    } catch {
      response.status(503).json({ status: 'error', database: 'mysql' });
    }
  });
  healthApp.use(apiErrorHandler);

  app.use('/health', healthApp);
  app.use('/api', ...guards, createApiRouter(), apiErrorHandler);
  return config;
}

export function createApiApp(env: NodeJS.ProcessEnv = process.env): {
  app: Express;
  config: ReturnType<typeof validateProductionConfig>;
} {
  const app = express();
  const config = attachApiRoutes(app, validateProductionConfig(env));
  return { app, config };
}

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const port = Number(process.env.PORT ?? 4000);
  const { app, config } = createApiApp(process.env);
  for (const warning of config.warnings) console.warn('[config]', warning);

  const server = app.listen(port, () =>
    console.log(`Restaurant ERP API listening on http://localhost:${port}`),
  );
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close(() => void closeMysqlPool().finally(() => process.exit(0)));
    });
  }
}
