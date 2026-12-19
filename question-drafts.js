import { draftKeyFor, readDocuments } from './wordcraft-drafts.js?v=2026-12-11-atomic';

export function questionKey(id) {
  return id == null ? 'questions:standalone' : `questions:job:${id}`;
}

export function questionCheck(id, data) {
  return { key: questionKey(id), field: 'version', expected: data?.version ?? null };
}

// Start each transaction immediately, including the last edit before a reload.
// IndexedDB orders writes to the same store. A stale tab cannot overwrite a newer draft.
export function saveQuestionDraft(store, id, previous, changes, checks = []) {
  const data = { ...previous, ...changes, version: crypto.randomUUID() };
  const saved = store.atomicUpdate({
    checks: [questionCheck(id, previous), ...checks],
    json: [[questionKey(id), data]]
  });
  return { data, saved };
}

export function questionContext(state, jobId, documents) {
  const job = state.jobs.find(item => item.id === jobId);
  return JSON.stringify({
    job: job && [job.id, job.company, job.role, job.description],
    samples: state.sampleDocuments.map(sample => sample.storageKey),
    savedAnswers: state.savedAnswers.map(item => item.id),
    sources: Object.entries(documents).map(([key, doc]) => [key, doc.sourceHash, doc.draftVersion])
  });
}

export async function readQuestionSources(state, jobId, sourceKeys, sessionKey, getRevision) {
  const { documents, json } = await readDocuments(state.store, sourceKeys, [sessionKey]);
  const revision = json[sessionKey]?.revision ?? null;
  if (revision !== getRevision()) {
    throw new Error('Documents or jobs changed in another tab. Reload this page before generating answers.');
  }
  const checks = [{ key: sessionKey, field: 'revision', expected: revision }];
  for (const key of sourceKeys) {
    checks.push({ key: draftKeyFor(key), store: 'blobs', field: 'version', expected: documents[key].draftVersion ?? null });
  }
  return { documents, checks, context: questionContext(state, jobId, documents) };
}
