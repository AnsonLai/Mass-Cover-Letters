export function draftKeyFor(sourceKey) {
  return `wordcraft:draft:${sourceKey}`;
}

export async function fingerprintBlob(blob) {
  if (!blob || typeof blob.arrayBuffer !== 'function') {
    throw new TypeError('A Blob is required to fingerprint a WordCraft draft source.');
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto SHA-256 is unavailable in this context.');
  }
  const digest = await subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sourceFingerprint(store, sourceKey, blob) {
  const digest = await fingerprintBlob(blob);
  const epoch = await store.getJson(`${draftKeyFor(sourceKey)}:source-version`);
  return epoch == null ? digest : `${digest}:${epoch}`;
}

export async function bumpSourceVersion(store, sourceKey) {
  const key = `${draftKeyFor(sourceKey)}:source-version`;
  const versions = await store.atomicUpdate({ increment: [key] });
  return versions[key];
}

async function resolveDraftDocument(values, sourceKey, sourceBlob) {
  const draftKey = draftKeyFor(sourceKey);
  const epochKey = `${draftKey}:source-version`;
  const source = values.blobs[sourceKey] || sourceBlob;
  const record = values.blobs[draftKey];
  if (!source) return { blob: null };
  const digest = await fingerprintBlob(source);
  const epoch = values.json[epochKey];
  const sourceHash = epoch == null ? digest : `${digest}:${epoch}`;
  return {
    sourceBlob: source, sourceStored: Boolean(values.blobs[sourceKey]), sourceHash, draftVersion: record?.version ?? null,
    blob: record?.sourceHash === sourceHash && record.blob ? record.blob : source
  };
}

export async function readDocuments(store, sourceKeys, jsonKeys = []) {
  const values = await store.readRecords({
    blobs: sourceKeys.flatMap(key => [key, draftKeyFor(key)]),
    json: [...jsonKeys, ...sourceKeys.map(key => `${draftKeyFor(key)}:source-version`)]
  });
  const documents = await Promise.all(sourceKeys.map(async key => [key, await resolveDraftDocument(values, key)]));
  return { documents: Object.fromEntries(documents), json: values.json };
}

export async function readDraftDocument(store, sourceKey, sourceBlob) {
  const values = await store.readRecords({
    blobs: [sourceKey, draftKeyFor(sourceKey)], json: [`${draftKeyFor(sourceKey)}:source-version`]
  });
  return resolveDraftDocument(values, sourceKey, sourceBlob);
}

export async function readDraftBlob(store, sourceKey, sourceBlob) {
  if (!sourceBlob) return null;
  return (await readDraftDocument(store, sourceKey, sourceBlob)).blob;
}

export async function documentChecks(store, sourceKeys) {
  const blobs = sourceKeys.map(draftKeyFor);
  const json = blobs.map(key => `${key}:source-version`);
  const values = await store.readRecords({ blobs, json });
  return [
    ...json.map(key => ({ key, expected: values.json[key] })),
    ...blobs.map(key => ({ key, store: 'blobs', field: 'version', expected: values.blobs[key]?.version ?? null }))
  ];
}

export async function saveDraft(store, sourceKey, sourceHash, blob, expectedVersion, requireSource = false) {
  const draftKey = draftKeyFor(sourceKey);
  const epochKey = `${draftKey}:source-version`;
  const values = await store.readRecords({ blobs: [sourceKey, draftKey], json: [epochKey] });
  const epoch = values.json[epochKey];
  if (requireSource && !values.blobs[sourceKey]) {
    throw new Error('This document was removed in another tab. Save your open edits through the editor’s File menu before reloading.');
  }
  if (values.blobs[sourceKey]) {
    const digest = await fingerprintBlob(values.blobs[sourceKey]);
    if ((epoch == null ? digest : `${digest}:${epoch}`) !== sourceHash) {
      throw new Error('This document was replaced in another tab. Save your open edits through the editor’s File menu before reloading.');
    }
  }
  const expectedEpoch = sourceHash.includes(':') ? Number(sourceHash.split(':').at(-1)) : null;
  const record = {
    sourceHash: String(sourceHash),
    blob,
    savedAt: new Date().toISOString(),
    version: crypto.randomUUID()
  };
  await store.atomicUpdate({
    checks: [
      { key: epochKey, expected: expectedEpoch },
      { key: sourceKey, store: 'blobs', field: 'size', expected: values.blobs[sourceKey]?.size ?? null },
      { key: draftKey, store: 'blobs', field: 'version', expected: expectedVersion === undefined ? values.blobs[draftKey]?.version ?? null : expectedVersion }
    ],
    blobs: [[draftKey, record]]
  });
  return record;
}

export async function removeDraft(store, sourceKey) {
  await store.remove(draftKeyFor(sourceKey));
}
