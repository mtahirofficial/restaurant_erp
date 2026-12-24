import 'dotenv/config';
import { closeMysqlPool } from '../db/mysql.js';
import { bootstrapOrganization } from './bootstrap.js';

try {
  const organization = await bootstrapOrganization();
  console.log(
    `${organization.created ? 'Created' : 'Already exists'} organization ` +
      `${organization.code} (${organization.name}); no Owner account was created.`,
  );
} catch (error) {
  console.error(
    'Organization bootstrap failed:',
    error instanceof Error ? error.message : 'Unknown error',
  );
  process.exitCode = 1;
} finally {
  await closeMysqlPool();
}
