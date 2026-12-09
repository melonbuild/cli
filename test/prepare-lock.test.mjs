import assert from 'node:assert/strict';
import {mkdtemp, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {withLock} from '../src/prepare.mjs';

test('withLock rejects concurrent live lock and reclaims dead-PID or aged empty lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-lock-'));
  try {
    // 1. Live lock blocks concurrent caller
    await withLock(dir, async () => {
      await assert.rejects(
        () => withLock(dir, async () => 'nope'),
        err => err.code === 'PREPARE_BUSY',
      );
    });

    // 2. Dead PID lock is automatically reclaimed
    const lockFile = join(dir, 'prepare.lock');
    await writeFile(lockFile, JSON.stringify({pid: 99999999, startedAt: Date.now()}) + '\n');
    const r1 = await withLock(dir, async () => 'reclaimed-dead');
    assert.equal(r1, 'reclaimed-dead');

    // 3. Old 0-byte lock (e.g. from older CLI killed mid-run) is reclaimed
    await writeFile(lockFile, '');
    const past = new Date(Date.now() - 60_000);
    await utimes(lockFile, past, past);
    const r2 = await withLock(dir, async () => 'reclaimed-empty');
    assert.equal(r2, 'reclaimed-empty');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
