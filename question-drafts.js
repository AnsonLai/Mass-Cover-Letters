import { draftKeyFor, readDocuments } from './wordcraft-drafts.js?v=2026-12-11-atomic';

export function questionKey(id) {
  return id == null ? 'questions:standalone' : `questions:job:${id}`;
}

export function questionCheck(id, data) {
  return { key: questionKey(id), field: 'version', expected: data?.version ?? null };
}

// Another tab can remove a job, or add the first one, while this draft is open.
// Saving it then would store text that no job shows.
export function questionOwnerCheck(id, sessionKey) {
  return {
    key: sessionKey, reason: 'owner',
    test: session => id == null ? !session?.jobs?.length : Boolean(session?.jobs?.some(job => job.id === id))
  };
}

// Start each transaction immediately, including the last edit before a reload.
// IndexedDB orders writes to the same store. A stale tab cannot overwrite a newer draft.
export function saveQuestionDraft(store, id, previous, changes, checks = []) {
  const data = { ...previous, ...changes, version: crypto.randomUUID() };
  const saved = store.atomicUpdate({
    checks: [...checks, questionCheck(id, previous)],
    json: [[questionKey(id), data]]
  });
  return { data, saved };
}

export function questionContext(state, jobId, documents) {
  const job = state.jobs.find(item => item.id === jobId);
  return JSON.stringify({
    job: job && [job.id, job.company, job.role, job.description],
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
