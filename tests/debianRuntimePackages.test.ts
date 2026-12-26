import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Run the runtime stage's actual shell loop against an isolated dpkg database.
const dockerfile = readFileSync(join(__dirname, '../Dockerfile'), 'utf8');
const guard = dockerfile
  .split('FROM base AS runtime')[1]
  .match(/for requirement in [\s\S]*?\bdone\b/)![0];
const requirements = [...guard.matchAll(/([\w-]+)=([\d:][^\s;]*)/g)];

const missingDebianPackageTools =
  process.platform !== 'linux' ||
  ['dpkg', 'dpkg-query'].some((tool) => {
    const { error } = spawnSync(tool, ['--version']);
    return error && 'code' in error && error.code === 'ENOENT';
  });

describe.skipIf(missingDebianPackageTools)(
  'Debian runtime package guard',
  () => {
    it.each([
      ['install ok installed', '1:4.13.1+dfsg1-0+deb12u1', 0],
      ['deinstall ok config-files', '1:4.13.1+dfsg1-0+deb12u1', 1],
      ['install ok unpacked', '1:4.13.1+dfsg1-0+deb12u1', 1],
      ['install ok installed', '1:4.13.1+dfsg1-0', 1],
    ] as const)(
      'checks login status %s and version %s',
      (status, version, expected) => {
        const dir = mkdtempSync(join(tmpdir(), 'dspace-dpkg-'));
        try {
          const records = requirements.map(([, name, minimum]) =>
            [
              'Package: ' + name,
              'Status: ' + (name === 'login' ? status : 'install ok installed'),
              'Version: ' + (name === 'login' ? version : minimum),
              'Architecture: all',
              'Maintainer: Test <test@example.org>',
              'Description: fixture',
              '',
            ].join('\n')
          );
          writeFileSync(join(dir, 'status'), records.join('\n'));
          const result = spawnSync('sh', ['-c', guard], {
            encoding: 'utf8',
            env: { ...process.env, DPKG_ADMINDIR: dir },
          });
          expect(result.status, result.stderr).toBe(expected);
          if (expected !== 0)
            expect(result.stderr).toContain(
              'Missing Debian security fix: login'
            );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    );
  }
);
