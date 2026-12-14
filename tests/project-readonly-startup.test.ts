import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('guest FUSE readiness, control pump, exact deadline and namespace-exit regression (local, no VM)', { timeout: 30_000 }, () => {
  const result = spawnSync('python3', ['-B', fileURLToPath(new URL('./project_readonly_startup_test.py', import.meta.url)), '-v'], { encoding: 'utf8', timeout: 25_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 11 tests/);
});
