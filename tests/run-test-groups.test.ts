import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
let runTestGroup: any;
let TEST_GROUPS: any;

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const { execSyncMock, existsSyncMock } = vi.hoisted(() => ({
  execSyncMock: vi.fn(),
  existsSyncMock: vi.fn(() => true),
}));
const frontendRoot = path.resolve(__dirname, '../frontend');

vi.mock('child_process', () => ({
  execSync: execSyncMock,
  default: { execSync: execSyncMock },
}));
vi.mock('fs', async () => {
  const actualFs = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actualFs,
    existsSync: existsSyncMock,
    default: { ...actualFs, existsSync: existsSyncMock },
  };
});

beforeAll(async () => {
  const fileUrl = pathToFileURL(
    path.resolve(__dirname, '../frontend/scripts/run-test-groups.mjs')
  );
  const mod = await import(fileUrl.toString());
  runTestGroup = mod.runTestGroup;
  TEST_GROUPS = mod.TEST_GROUPS;
});

afterEach(() => {
  execSyncMock.mockReset();
  existsSyncMock.mockClear();
  delete process.env.REMOTE_SMOKE;
  delete process.env.REMOTE_MIGRATION;
  delete process.env.REMOTE_COMPLETIONIST_AWARD_III;
});

async function loadTestGroupsWithEnv(env: Record<string, string>) {
  vi.resetModules();
  Object.assign(process.env, env);
  const fileUrl = pathToFileURL(
    path.resolve(__dirname, '../frontend/scripts/run-test-groups.mjs')
  );
  const mod = await import(fileUrl.toString());
  return mod.TEST_GROUPS;
}

// Basic sanity check that TEST_GROUPS is populated
describe('run-test-groups', () => {
  it('exposes test groups', () => {
    expect(Array.isArray(TEST_GROUPS)).toBe(true);
    expect(TEST_GROUPS.length).toBeGreaterThan(0);
  });

  it('returns true when exec succeeds', () => {
    execSyncMock.mockImplementation(() => ({}) as any);
    const result = runTestGroup({
      name: 'Demo',
      files: ['demo.spec.ts'],
      parallel: false,
    });
    expect(execSyncMock).toHaveBeenCalledWith(
      expect.stringContaining('demo.spec.ts --workers=1 --reporter=dot'),
      expect.objectContaining({ cwd: frontendRoot })
    );
    expect(result).toBe(true);
  });

  it('returns false when exec fails', () => {
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    let result = true;
    try {
      execSyncMock.mockImplementation(() => {
        throw new Error('fail');
      });
      result = runTestGroup({
        name: 'Fail',
        files: ['fail.spec.ts'],
        parallel: true,
        workers: 2,
      });
    } finally {
      consoleErrorSpy.mockRestore();
    }
    expect(execSyncMock).toHaveBeenCalledWith(
      expect.stringContaining('fail.spec.ts --workers=2 --reporter=dot'),
      expect.objectContaining({ cwd: frontendRoot })
    );
    expect(result).toBe(false);
  });

  it('applies grep patterns when provided', () => {
    execSyncMock.mockImplementation(() => ({}) as any);
    runTestGroup({
      name: 'Grep',
      files: ['alpha.spec.ts'],
      parallel: true,
      workers: 3,
      grep: 'foo|bar',
    });
    expect(execSyncMock).toHaveBeenCalledWith(
      expect.stringContaining(
        'alpha.spec.ts -g "foo|bar" --workers=3 --reporter=dot'
      ),
      expect.objectContaining({ cwd: frontendRoot })
    );
  });

  it('includes every e2e spec in the configured groups', () => {
    const e2eDir = path.resolve(__dirname, '../frontend/e2e');
    const specFiles = fs
      .readdirSync(e2eDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.spec.ts'))
      .map((entry) => entry.name)
      .sort();

    const groupedFiles = new Set(
      TEST_GROUPS.flatMap((group: any) => (group.files ? group.files : []))
    );

    const optionalRemoteSpecs = new Set([
      'remote-release-smoke.spec.ts',
      'remote-legacy-migration.spec.ts',
      'remote-completionist-award-iii.spec.ts',
      'remote-chat-smoke.spec.ts',
    ]);
    const missingFiles = specFiles.filter(
      (file) => !groupedFiles.has(file) && !optionalRemoteSpecs.has(file)
    );

    expect(missingFiles).toEqual([]);
  });

  it('runs the World host journey in an unfiltered local PR group', () => {
    const groups = TEST_GROUPS.filter((group: any) =>
      group.files?.includes('world-preview-host.spec.ts')
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].grep).toBeUndefined();
  });

  it('keeps an explicit integration group for the custom content journey', () => {
    const integrationGroup = TEST_GROUPS.find(
      (group: any) => group.name === 'Integration Tests'
    );

    expect(integrationGroup).toBeDefined();
    expect(integrationGroup.files).toContain('custom-content.spec.ts');
    expect(integrationGroup.grep).toContain(
      'integrate custom items, processes, and quests'
    );
    expect(integrationGroup.parallel).toBe(false);
  });

  it('includes remote harness groups when remote env flags are enabled', async () => {
    const groups = await loadTestGroupsWithEnv({
      REMOTE_SMOKE: '1',
      REMOTE_MIGRATION: '1',
      REMOTE_COMPLETIONIST_AWARD_III: '1',
    });
    const allGroupedFiles = new Set(
      groups.flatMap((group: any) => group.files || [])
    );

    expect(allGroupedFiles.has('remote-release-smoke.spec.ts')).toBe(true);
    expect(allGroupedFiles.has('remote-legacy-migration.spec.ts')).toBe(true);
    expect(allGroupedFiles.has('remote-completionist-award-iii.spec.ts')).toBe(
      true
    );
  });
});
