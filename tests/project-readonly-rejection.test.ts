import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

test('failed SQLite opens release only newly acquired keepers; old leases and unknown cleanup remain protected', {timeout:30_000},()=>{
  const result=spawnSync('/usr/bin/python3',['-B',fileURLToPath(new URL('./project_readonly_rejection_test.py',import.meta.url)),'-v'],{encoding:'utf8',timeout:25_000});
  assert.equal(result.error,undefined);assert.equal(result.signal,null);assert.equal(result.status,0,result.stdout+result.stderr);assert.match(result.stderr,/Ran 10 tests/);
});
