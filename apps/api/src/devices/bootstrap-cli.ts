import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { closeMysqlPool } from '../db/mysql.js';
import { verifyPassword } from '../auth/security.js';
import { bootstrapMainPos, writeDesktopDeviceId } from './bootstrap.js';

async function hiddenPrompt(label: string) {
  if (!stdin.isTTY || !stdin.setRawMode)
    throw new Error('Run this one-time setup in an interactive terminal.');
  stdout.write(label);
  return await new Promise<string>((resolve, reject) => {
    let value = '';
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) {
          cleanup();
          reject(new Error('Cancelled'));
          return;
        }
        if (byte === 13 || byte === 10) {
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (byte === 8 || byte === 127) value = value.slice(0, -1);
        else if (byte >= 32 && byte <= 126) value += String.fromCharCode(byte);
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

try {
  const readline = createInterface({ input: stdin, output: stdout });
  const identifier = (await readline.question('IMR Owner username or email: ')).trim();
  readline.close();
  const password = await hiddenPrompt('Owner password: ');
  if (!identifier || !password) throw new Error('Owner username/email and password are required.');

  const result = await bootstrapMainPos(identifier, password, verifyPassword);
  const envPath = fileURLToPath(new URL('../../../desktop/.env.local', import.meta.url));
  let envUpdated = false;
  try {
    await writeDesktopDeviceId(envPath, result.deviceId);
    envUpdated = true;
  } catch (error) {
    console.error(
      `Database setup succeeded, but desktop env update failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    console.error(`Set VITE_POS_DEVICE_ID=${result.deviceId} in ${envPath}`);
    process.exitCode = 1;
  }
  console.log(
    `POS setup for ${result.organizationCode}/${result.branchCode} is ready. ` +
      `Branch ${result.createdBranch ? 'created' : 'already existed'}; ` +
      `stock location ${result.createdLocation ? 'created' : 'already existed'}; ` +
      `device ${result.createdDevice ? 'registered' : 'already registered'}.`,
  );
  console.log(`Device UUID: ${result.deviceId}`);
  if (envUpdated) console.log('Desktop configuration updated in apps/desktop/.env.local.');
} catch (error) {
  console.error('POS setup failed:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
} finally {
  await closeMysqlPool();
}
