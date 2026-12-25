import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkUpdate, isUpgrade, offerUpdate } from '../bin/update.js';

test('only newer stable releases are offered, including across major versions', () => {
  assert.ok(isUpgrade('2.9.0', '2.10.0'));
  assert.ok(isUpgrade('2.10.0', '3.0.0'));
  for (const value of ['1.1.0', '2.0.0', '2.0.1-beta.1', 'latest', '3.0.0; echo', null]) {
    assert.equal(isUpgrade('2.0.0', value), false);
  }
});

test('checks share the daily cache, including failed lookups, with explicit refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cue-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const lookup = async () => {
    if (++calls === 2) throw new Error('offline');
    return '2.1.0';
  };
  const check = (now, force) => checkUpdate({ current: '2.0.0', dir, now, force, lookup });
  assert.deepEqual(await check(0), { current: '2.0.0', latest: '2.1.0', checked: true, update_available: true, check_status: 'ok' });
  assert.equal((await check(86399999)).checked, false);
  assert.equal((await check(86400000)).latest, null);
  assert.deepEqual(await check(86400001), {
    current: '2.0.0', latest: null, checked: false, update_available: false, check_status: 'failed',
  });
  assert.equal((await check(86400002, true)).latest, '2.1.0');
  assert.equal(calls, 3);
});

test('an up-to-date install is distinct from an unavailable registry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cue-current-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const latest of ['2.0.4', 'invalid']) {
    const result = await checkUpdate({ current: '2.0.4', dir, force: true, lookup: async () => latest });
    assert.equal(result.update_available, false);
    assert.equal(result.check_status, latest === '2.0.4' ? 'ok' : 'failed');
  }
});

test('the offered version is installed only with an explicit yes', async () => {
  const data = { current: '2.0.0', latest: '2.1.0', checked: true };
  const installs = [];
  const install = async v => installs.push(v);
  for (const answer of [undefined, '', 'no', 'n', 'not now']) {
    await offerUpdate(data, async () => answer, true, install);
  }
  await offerUpdate({ ...data, checked: false }, assert.fail, true, install);
  await offerUpdate({ ...data, latest: '1.1.0' }, assert.fail, true, install);
  assert.deepEqual(installs, []);
  await offerUpdate(data, async (prompt, intro) => {
    assert.match(intro, /2\.1\.0/);
    assert.match(prompt, /y\/N/);
    return '是';
  }, true, install);
  assert.deepEqual(installs, ['2.1.0']);
});
