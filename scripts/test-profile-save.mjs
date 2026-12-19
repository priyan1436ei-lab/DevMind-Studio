import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { LocalProfileStore } from '../server/localAuth.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-save-'));
const dir = path.join(root, 'data');
try {
  const store = new LocalProfileStore(dir);
  const { id } = store.createProfile({ displayName: 'QA', passcode: '1234' });
  fs.renameSync(dir, dir + '-saved');
  fs.writeFileSync(dir, 'blocked');
  const before = store.listProfiles();
  for (const operation of [
    () => store.createProfile({ displayName: 'Unsaved' }),
    () => store.linkCloudAccount(id, 'test'),
    () => store.deleteProfile(id),
  ]) {
    assert.throws(operation, /save local profiles/);
    assert.deepEqual(store.listProfiles(), before);
  }
  fs.unlinkSync(dir);
  fs.renameSync(dir + '-saved', dir);
  const reopened = new LocalProfileStore(dir);
  assert.throws(() => reopened.verifyAndTouchProfile(id, 'wrong'), /Invalid/);
  assert.equal(reopened.verifyAndTouchProfile(id, '1234').id, id);
  reopened.linkCloudAccount(id, 'test');
  assert.equal(new LocalProfileStore(dir).getProfile(id).linkedCloudUid, 'test');
  assert.ok(reopened.deleteProfile(id));
  assert.deepEqual(new LocalProfileStore(dir).listProfiles(), []);
  console.log('PASS profile save, rollback, restart, unlock, link and delete');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
