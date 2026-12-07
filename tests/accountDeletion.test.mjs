import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createAccountDeletionHandler } from '../supabase/functions/_shared/accountDeletion.ts';

const { Request } = globalThis;
const userId = 'a0000000-0000-4000-8000-000000000001';
const otherUser = 'b0000000-0000-4000-8000-000000000002';
const sessionId = 'c0000000-0000-4000-8000-000000000003';
const jwt = (claims = { session_id: sessionId }) =>
  'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
const request = (token = jwt(), body = {}) => new Request('https://crossa.test/delete-account', {
  method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
});

function fixture({ current = 1, legacy = 1, nested = false, overrides = {} } = {}) {
  const events = [];
  const objects = new Map(['profile-photos', 'avatars'].map((bucket) => [bucket, new Set([otherUser + '/keep.jpg'])]));
  for (const [bucket, count] of [['profile-photos', current], ['avatars', legacy]]) {
    for (let i = 0; i < count; i++) objects.get(bucket).add(userId + '/' + String(i).padStart(5, '0') + '.jpg');
    if (nested) objects.get(bucket).add(userId + '/nested/deeper/photo.jpg');
  }
  const backend = {
    async verifyUser(token) { events.push(['verify', token]); return userId; },
    async sessionIsActive(id, session) { events.push(['session', id, session]); return true; },
    async listPhotos(bucket, prefix, limit) {
      events.push(['list', bucket, prefix]);
      const entries = new Map();
      for (const path of objects.get(bucket)) {
        if (!path.startsWith(prefix + '/')) continue;
        const rest = path.slice(prefix.length + 1);
        const name = rest.split('/')[0];
        entries.set(name, { name, id: rest.includes('/') ? null : path });
      }
      return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);
    },
    async removePhotos(bucket, paths) {
      events.push(['remove', bucket, paths]);
      for (const path of paths) {
        assert.ok(path.startsWith(userId + '/'));
        objects.get(bucket).delete(path);
      }
    },
    async revokeSessions(token) { events.push(['revoke', token]); },
    async deleteUser(id) {
      events.push(['delete', id]);
      assert.equal(id, userId);
      for (const paths of objects.values()) assert.ok(![...paths].some((path) => path.startsWith(userId + '/')));
    },
    ...overrides,
  };
  return { events, objects, handler: createAccountDeletionHandler(() => backend) };
}

test('deletion drains more than 1000 current photos and legacy nested photos without touching another user', async () => {
  const { handler, objects, events } = fixture({ current: 1205, legacy: 105, nested: true });
  const response = await handler(request(jwt(), { userId: otherUser }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  for (const paths of objects.values()) assert.deepEqual([...paths], [otherUser + '/keep.jpg']);
  assert.deepEqual(events.slice(-2), [['revoke', jwt()], ['delete', userId]]);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('an account with no photos can still be deleted', async () => {
  assert.equal((await fixture({ current: 0, legacy: 0 }).handler(request())).status, 200);
});

test('preflight and unsupported methods perform no account operations', async () => {
  const { handler, events } = fixture();
  assert.equal((await handler(new Request('https://crossa.test', { method: 'OPTIONS' }))).status, 204);
  assert.equal((await handler(new Request('https://crossa.test'))).status, 405);
  assert.equal((await handler(new Request('https://crossa.test', { method: 'POST' }))).status, 401);
  assert.deepEqual(events, []);
});

test('unverified tokens and ended sessions cannot delete photos or accounts', async () => {
  for (const overrides of [{ verifyUser: async () => null }, { sessionIsActive: async () => false }]) {
    const { handler, events } = fixture({ overrides });
    assert.equal((await handler(request())).status, 401);
    assert.ok(!events.some(([kind]) => ['list', 'remove', 'revoke', 'delete'].includes(kind)));
  }
  for (const token of [jwt({}), jwt({ session_id: 'invalid' }), 'malformed']) {
    const { handler, events } = fixture();
    assert.equal((await handler(request(token))).status, 401);
    assert.ok(!events.some(([kind]) => kind === 'list'));
  }
});

test('session verification outages fail closed without exposing internal errors', async () => {
  const { handler, events } = fixture({ overrides: { sessionIsActive: async () => { throw new Error('private database detail'); } } });
  const response = await handler(request());
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes('private database detail'));
  assert.ok(!events.some(([kind]) => kind === 'list'));
});

test('storage listing and removal failures preserve the account and session for retry', async () => {
  for (const method of ['listPhotos', 'removePhotos']) {
    const { handler, events } = fixture({ overrides: { [method]: async () => { throw new Error('storage unavailable'); } } });
    assert.equal((await handler(request())).status, 500);
    assert.ok(!events.some(([kind]) => kind === 'revoke' || kind === 'delete'));
  }
});

test('failed session revocation prevents account deletion', async () => {
  const { handler, events } = fixture({ overrides: { revokeSessions: async () => { throw new Error('unavailable'); } } });
  assert.equal((await handler(request())).status, 500);
  assert.ok(!events.some(([kind]) => kind === 'delete'));
});

test('a deletion failure after session revocation tells the user to sign in again', async () => {
  const { handler } = fixture({ overrides: { deleteUser: async () => { throw new Error('delete failed'); } } });
  const response = await handler(request());
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /Sign in again/);
});

test('unexpected object names and a storage service that makes no progress stop safely', async () => {
  for (const entry of [{ name: '../outside.jpg', id: 'file' }, { name: 'stuck.jpg', id: 'file' }]) {
    const { handler, events } = fixture({ overrides: {
      listPhotos: async () => [entry], removePhotos: async () => {},
    } });
    assert.equal((await handler(request())).status, 500);
    assert.ok(!events.some(([kind]) => kind === 'delete' || kind === 'revoke'));
  }
});
