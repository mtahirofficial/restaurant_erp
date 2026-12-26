import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFile,
  constants,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function listManifestPaths() {
  const paths = [path.join(root, 'package.json')];
  for (const group of ['apps', 'packages']) {
    const groupDir = path.join(root, group);
    const entries = await readdir(groupDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(groupDir, entry.name, 'package.json');
      try {
        await readFile(manifest, 'utf8');
        paths.push(manifest);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  return paths;
}

async function listFilesRecursive(directory, filter) {
  const found = [];
  let entries = [];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return found;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', '.git', 'dist', '.next', '.next-dev', 'target'].includes(entry.name)) {
        continue;
      }
      found.push(...(await listFilesRecursive(full, filter)));
    } else if (!filter || filter(full)) {
      found.push(full);
    }
  }
  return found;
}

const destructiveEnvCommandPatterns = [
  {
    name: 'shell delete/move/truncate targeting .env',
    pattern:
      /\b(?:rm|del|erase|Remove-Item|ri|Clear-Content|clc|Set-Content|sc|mv|Move-Item|git\s+clean\b[^;&|]*-[a-zA-Z]*[xX])\b[^\n;&|]*\.env\b/i,
  },
  {
    name: 'shell overwrite redirect targeting .env',
    pattern:
      /(?:^|[^>&])>\s*["']?[^\s"'|;&]*\.env(?:\.(?:local|production|development|test))?(?:["']|\s|$)/i,
  },
  {
    name: 'copying .env.example over .env without no-clobber',
    pattern:
      /\b(?:cp|copy|Copy-Item)\b(?![^\n]*(?:\s-n\b|--no-clobber\b|-NoClobber\b))[^\n]*\.env\.example[^\n]*\.env\b/i,
  },
];

const destructiveEnvCodePatterns = [
  {
    name: 'delete/truncate call targeting .env',
    pattern:
      /\b(?:unlink|unlinkSync|rm|rmSync|truncate|truncateSync|remove_file)\s*\([^)]*\.env\b/i,
  },
  {
    name: 'write/overwrite call targeting .env',
    pattern: /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|fs::write)\s*\([^)]*\.env\b/i,
  },
  {
    name: 'copyFile onto .env without COPYFILE_EXCL',
    pattern: /\b(?:copyFile|copyFileSync)\s*\([^)]*\.env(?:\.example)?[^)]*\)/i,
    allowWhen: (match) => /COPYFILE_EXCL/.test(match),
  },
  {
    name: 'rename overwriting .env',
    pattern: /\b(?:rename|renameSync|fs::rename)\s*\([^)]*\.env\b/i,
  },
];

test('no package.json script deletes, truncates, cleans, or overwrites .env files', async () => {
  const manifests = await listManifestPaths();
  assert.ok(manifests.length >= 4);
  for (const manifestPath of manifests) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const scripts = manifest.scripts ?? {};
    for (const [name, command] of Object.entries(scripts)) {
      const text = String(command);
      for (const rule of destructiveEnvCommandPatterns) {
        assert.equal(
          rule.pattern.test(text),
          false,
          `${path.relative(root, manifestPath)} script "${name}" matched ${rule.name}: ${text}`,
        );
      }
      assert.equal(
        /\bgit\s+clean\b/i.test(text),
        false,
        `${path.relative(root, manifestPath)} script "${name}" must not run git clean`,
      );
    }
  }
});

test('repo scripts, build configs, setup CLIs, and migration code cannot overwrite or delete .env', async () => {
  const files = [
    ...(await listFilesRecursive(
      path.join(root, 'scripts'),
      (file) => !file.endsWith('env-safety.test.mjs'),
    )),
    ...(await listFilesRecursive(path.join(root, 'apps', 'desktop', 'scripts'))),
    ...(await listFilesRecursive(
      path.join(root, 'apps', 'api', 'src', 'db'),
      (file) => !file.endsWith('.test.ts'),
    )),
    ...(await listFilesRecursive(path.join(root, 'apps', 'api', 'src', 'organizations'))),
    ...(await listFilesRecursive(
      path.join(root, 'apps', 'api', 'src', 'devices'),
      (file) => !file.endsWith('.test.ts'),
    )),
    ...(await listFilesRecursive(path.join(root, 'apps', 'api', 'src', 'pos'), (file) =>
      /demo-.*-cli\.ts$/.test(file),
    )),
    path.join(root, 'apps', 'api', 'src', 'auth', 'create-owner.ts'),
    path.join(root, 'apps', 'web', 'next.config.ts'),
    path.join(root, 'apps', 'desktop', 'vite.config.ts'),
    path.join(root, 'apps', 'desktop', 'src-tauri', 'build.rs'),
    path.join(root, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'),
    ...(await listFilesRecursive(path.join(root, 'apps', 'desktop', 'src-tauri', 'src'), (file) =>
      file.endsWith('.rs'),
    )),
  ];

  for (const file of files) {
    const relative = path.relative(root, file).replaceAll('\\', '/');
    const contents = await readFile(file, 'utf8');
    if (relative === 'apps/api/src/devices/bootstrap.ts') {
      // Allowlisted solely for updating VITE_POS_DEVICE_ID inside .env.local safely.
      assert.match(contents, /path\.basename\(envPath\)\s*!==\s*'\.env\.local'/);
      assert.match(contents, /flag:\s*'wx'/);
      assert.doesNotMatch(contents, /\.env\.example/);
      continue;
    }
    for (const rule of destructiveEnvCodePatterns) {
      const match = contents.match(rule.pattern);
      if (match && (!rule.allowWhen || !rule.allowWhen(match[0]))) {
        assert.fail(`${relative} matched ${rule.name}: ${match[0]}`);
      }
    }
  }
});

test('Web and Desktop configs remain independent of each other and API .env files', async () => {
  const webConfig = await readFile(path.join(root, 'apps', 'web', 'next.config.ts'), 'utf8');
  const desktopConfig = await readFile(
    path.join(root, 'apps', 'desktop', 'vite.config.ts'),
    'utf8',
  );
  const desktopDev = await readFile(
    path.join(root, 'apps', 'desktop', 'scripts', 'dev.cjs'),
    'utf8',
  );

  assert.doesNotMatch(webConfig, /apps\/desktop|VITE_|TAURI_/);
  assert.doesNotMatch(desktopConfig, /apps\/web|apps\/api|NEXT_PUBLIC_|MYSQL_/);
  assert.doesNotMatch(
    desktopDev,
    /apps\/web|apps\/api|NEXT_PUBLIC_|MYSQL_|(?:^|['"`/\\])\.env(?:\.|['"`\s/\\]|$)/,
  );
});

test('.gitignore ignores all secret env files while keeping .env.example files unignored and no secrets tracked', () => {
  const shouldIgnore = [
    '.env',
    'apps/api/.env',
    'apps/web/.env',
    'apps/web/.env.local',
    'apps/desktop/.env',
    'apps/desktop/.env.local',
    '.env.production',
    '.env.development',
    '.env.test',
    'prod.env',
    'apps/api/secrets.env',
    '.envrc',
  ];
  for (const candidate of shouldIgnore) {
    const result = spawnSync('git', ['check-ignore', '-q', candidate], { cwd: root });
    assert.equal(result.status, 0, `Expected ${candidate} to be ignored by .gitignore`);
  }

  const mustTrackExamples = [
    '.env.example',
    'apps/api/.env.example',
    'apps/web/.env.example',
    'apps/desktop/.env.example',
  ];
  for (const candidate of mustTrackExamples) {
    const result = spawnSync('git', ['check-ignore', '-q', candidate], { cwd: root });
    assert.notEqual(result.status, 0, `Expected ${candidate} NOT to be ignored by .gitignore`);
  }

  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  const trackedEnvSecrets = tracked.filter((file) => {
    const base = path.posix.basename(file);
    if (base === '.env.example') return false;
    return (
      base === '.env' || base.startsWith('.env.') || base.endsWith('.env') || base === '.envrc'
    );
  });
  assert.deepEqual(trackedEnvSecrets, []);
});

test('postinstall shim script preserves root, API, Web, and Desktop .env files byte-for-byte', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'restaurant-env-postinstall-'));
  try {
    await mkdir(path.join(tempRoot, 'scripts'), { recursive: true });
    await mkdir(path.join(tempRoot, 'node_modules', 'pnpm', 'bin'), { recursive: true });
    await mkdir(path.join(tempRoot, 'apps', 'api'), { recursive: true });
    await mkdir(path.join(tempRoot, 'apps', 'web'), { recursive: true });
    await mkdir(path.join(tempRoot, 'apps', 'desktop'), { recursive: true });

    await copyFile(
      path.join(root, 'scripts', 'ensure-pnpm-shim.cjs'),
      path.join(tempRoot, 'scripts', 'ensure-pnpm-shim.cjs'),
    );
    await writeFile(
      path.join(tempRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'),
      'export {};\n',
      'utf8',
    );

    const sentinels = new Map([
      [path.join(tempRoot, '.env'), 'ROOT_SENTINEL=keep-me-1\n'],
      [
        path.join(tempRoot, 'apps', 'api', '.env'),
        'MYSQL_USER=sentinel\nMYSQL_PASSWORD=keep-me-2\n',
      ],
      [path.join(tempRoot, 'apps', 'web', '.env.local'), 'NEXT_PUBLIC_API_URL=http://sentinel\n'],
      [path.join(tempRoot, 'apps', 'desktop', '.env.local'), 'VITE_POS_DEVICE_ID=sentinel-id\n'],
    ]);
    const before = new Map();
    for (const [file, content] of sentinels) {
      await writeFile(file, content, 'utf8');
      before.set(file, sha256(content));
    }

    for (let run = 0; run < 2; run++) {
      const result = spawnSync(
        process.execPath,
        [path.join(tempRoot, 'scripts', 'ensure-pnpm-shim.cjs')],
        { cwd: tempRoot, encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }

    for (const [file, hash] of before) {
      const after = await readFile(file, 'utf8');
      assert.equal(sha256(after), hash, `Sentinel env file changed: ${file}`);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('desktop dev launcher preserves sentinel .env files byte-for-byte', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'restaurant-env-dev-'));
  try {
    const desktopDir = path.join(tempRoot, 'apps', 'desktop');
    await mkdir(path.join(desktopDir, 'scripts'), { recursive: true });
    await mkdir(path.join(desktopDir, 'node_modules', '@tauri-apps', 'cli'), { recursive: true });
    await mkdir(path.join(tempRoot, 'apps', 'api'), { recursive: true });

    await copyFile(
      path.join(root, 'apps', 'desktop', 'scripts', 'dev.cjs'),
      path.join(desktopDir, 'scripts', 'dev.cjs'),
    );
    await writeFile(
      path.join(desktopDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'),
      'process.exit(0);\n',
      'utf8',
    );

    const sentinels = [
      [path.join(tempRoot, '.env'), 'ROOT_SENTINEL=keep\n'],
      [path.join(tempRoot, 'apps', 'api', '.env'), 'API_SENTINEL=keep\n'],
      [path.join(desktopDir, '.env'), 'DESKTOP_SENTINEL=keep\n'],
      [path.join(desktopDir, '.env.local'), 'VITE_API_URL=http://sentinel\n'],
    ];
    for (const [file, content] of sentinels) await writeFile(file, content, 'utf8');

    const result = spawnSync(process.execPath, [path.join(desktopDir, 'scripts', 'dev.cjs')], {
      cwd: desktopDir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);

    for (const [file, content] of sentinels) {
      assert.equal(await readFile(file, 'utf8'), content);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('non-clobbering .env.example initialization never overwrites an existing .env', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'restaurant-env-example-'));
  try {
    const examplePath = path.join(tempRoot, '.env.example');
    const envPath = path.join(tempRoot, '.env');
    await writeFile(examplePath, 'MYSQL_PASSWORD=change-me\n', 'utf8');
    await writeFile(envPath, 'MYSQL_PASSWORD=existing-local-secret\n', 'utf8');

    await assert.rejects(
      () => copyFile(examplePath, envPath, constants.COPYFILE_EXCL),
      (error) => error?.code === 'EEXIST',
    );
    assert.equal(await readFile(envPath, 'utf8'), 'MYSQL_PASSWORD=existing-local-secret\n');
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
