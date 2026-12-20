import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDocumentStore
} from '../document-store.js';

test('createDocumentStore persists blobs and json values in the adapter', async () => {
  const store = await createDocumentStore();

  await store.putBlob('doc-1', new Blob(['abc']));
  await store.putJson('meta-1', { ok: true });

  const savedBlob = await store.getBlob('doc-1');
  const savedJson = await store.getJson('meta-1');

  assert.equal(await savedBlob.text(), 'abc');
  assert.deepEqual(savedJson, { ok: true });
});

test('atomic update rolls back documents, metadata, backups and epochs on invalid data', async () => {
  const store = await createDocumentStore();
  await store.atomicUpdate({
    blobs: [['letter', new Blob(['old'])], ['backup', new Blob(['tracked'])]],
    json: [['session', { revision: 'old' }], ['epoch', 1]]
  });
  await assert.rejects(store.atomicUpdate({
    blobs: [['letter', new Blob(['new'])]],
    json: [['session', { revision: 'new' }], ['uncloneable', () => {}]],
    remove: ['backup'], increment: ['epoch']
  }));
  assert.equal(await (await store.getBlob('letter')).text(), 'old');
  assert.equal(await (await store.getBlob('backup')).text(), 'tracked');
  assert.deepEqual(await store.getJson('session'), { revision: 'old' });
  assert.equal(await store.getJson('epoch'), 1);
});

test('a stale session commit cannot overwrite documents and concurrent increments are retained', async () => {
  const store = await createDocumentStore();
  await store.putJson('session', { revision: 'initial' });
  const commits = await Promise.allSettled(['first', 'second'].map(revision => store.atomicUpdate({
    checks: [{ key: 'session', field: 'revision', expected: 'initial' }],
    blobs: [['result', new Blob([revision])]], json: [['session', { revision }]]
  })));
  assert.equal(commits.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(commits.find(result => result.status === 'rejected').reason.name, 'ConflictError');
  const saved = await store.readRecords({ blobs: ['result'], json: ['session'] });
  assert.equal(await saved.blobs.result.text(), saved.json.session.revision);
  await Promise.all(Array.from({ length: 10 }, () => store.atomicUpdate({ increment: ['epoch'] })));
  assert.equal(await store.getJson('epoch'), 10);
});

test('a check can test a whole record and say why it failed', async () => {
  const store = await createDocumentStore();
  const write = () => store.atomicUpdate({
    checks: [{ key: 'session-test', reason: 'owner', test: value => value?.jobs?.length === 1 }], json: [['draft-test', 'text']]
  });
  await assert.rejects(write(), error => error.name === 'ConflictError' && error.reason === 'owner');
  assert.equal(await store.getJson('draft-test'), null);
  await store.putJson('session-test', { jobs: [{}] });
  await write();
  assert.equal(await store.getJson('draft-test'), 'text');
});
