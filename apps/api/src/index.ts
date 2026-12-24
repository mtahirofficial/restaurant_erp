import 'dotenv/config';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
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

const app = express();
app.disable('x-powered-by');
app.use(helmet());
const port = Number(process.env.PORT ?? 4000);
if (process.env.AUTH_TRUST_PROXY === 'true') app.set('trust proxy', 1);

const allowedOrigins = new Set(
  (
    process.env.CORS_ORIGIN ??
    'http://localhost:3000,http://localhost:5173,http://localhost:1420,http://127.0.0.1:1420,http://tauri.localhost,tauri://localhost'
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
);
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) callback(null, true);
      else callback(new Error('Origin is not allowed'));
    },
    credentials: true,
  }),
);
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.get('/health', (_request, response) =>
  response.json({ status: 'ok', service: 'restaurant-erp-api' }),
);
app.get('/health/database', async (_request, response) => {
  try {
    await getMysqlPool().query('SELECT 1');
    response.json({ status: 'ok', database: 'mysql' });
  } catch {
    response.status(503).json({ status: 'error', database: 'mysql' });
  }
});
app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use('/api/roles', rolesRouter);
app.use('/api/permissions', permissionsRouter);
app.use('/api/devices', devicesRouter);
app.use('/api/sync', syncRouter);
app.use('/api/pos', posRouter);
app.use('/api/management', managementRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/expenses', expensesRouter);
app.use(
  (
    error: unknown,
    _request: express.Request,
    response: express.Response,
    _next: express.NextFunction,
  ) => {
    // Never serialize driver errors, request bodies, credentials, or token values.
    console.error('API request failed', error instanceof Error ? error.name : 'UnknownError');
    void _next;
    if (error && typeof error === 'object' && 'status' in error && error.status === 413)
      return response.status(413).json({
        error: { code: 'REQUEST_TOO_LARGE', message: 'Request payload exceeds the allowed size' },
      });
    return response
      .status(500)
      .json({ error: { code: 'INTERNAL_ERROR', message: 'The request could not be completed' } });
  },
);

const server = app.listen(port, () =>
  console.log(`Restaurant ERP API listening on http://localhost:${port}`),
);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close(() => void closeMysqlPool().finally(() => process.exit(0)));
  });
}
