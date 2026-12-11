import { readDraftDocument, saveDraft } from './wordcraft-drafts.js?v=2026-12-11-atomic';

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// One serialized owner of the iframe. Bindings never follow mutable UI selection.
export function createWordcraftSession({ bridge, store, onStatus = () => {} }) {
  let active = null;
  let queue = Promise.resolve();
  const serialize = operation => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };
  async function flushCurrent({ settle = false, allowCleanExternal = false } = {}) {
    if (!active) return;
    for (let attempt = 0; attempt < (settle ? 4 : 1); attempt += 1) {
      const state = await bridge.state();
      if (state.documentId !== active.documentId) {
        if (allowCleanExternal && !state.dirty) { active = null; return; }
        throw new Error('A different file was opened inside WordCraft. Save it through its File menu before reopening an application preview.');
      }
      if (state.revision === active.savedRevision) return;
      onStatus('saving');
      const snapshot = await bridge.snapshot(active.filename);
      if (snapshot.documentId !== active.documentId) throw new Error('The editor document changed while saving. Your edits remain open.');
      const blob = new Blob([snapshot.bytes], { type: DOCX_TYPE });
      const draft = await saveDraft(store, active.key, active.sourceHash, blob, active.draftVersion,
        active.requireStoredSource || active.sourceStored);
      active.draftVersion = draft.version;
      // Acknowledge only after the Blob and source fingerprint are stored atomically.
      if (await bridge.acknowledge(snapshot.revision)) {
        active.savedRevision = snapshot.revision;
        onStatus('saved');
        return;
      }
      onStatus('pending');
    }
    if (settle) throw new Error('The document kept changing while saving. Please retry before switching or exporting.');
  }
  return {
    getActiveBinding() { return active ? { ...active } : null; },
    flush(options = {}) {
      return serialize(async () => {
        try { await flushCurrent(options); }
        catch (error) { onStatus('error', error); throw error; }
      });
    },
    open(binding, isCurrent = () => true) {
      return serialize(async () => {
        if (!isCurrent()) return false;
        try {
          await flushCurrent({ settle: true, allowCleanExternal: true });
          const { sourceHash, blob, draftVersion, sourceStored } = await readDraftDocument(store, binding.key, binding.sourceBlob);
          if (binding.requireStoredSource && !sourceStored) {
            throw new Error('This document was removed in another tab. Reload the application list.');
          }
          if (!isCurrent()) return false;
          if (active?.key === binding.key && active.sourceHash === sourceHash) {
            if (active.draftVersion !== draftVersion) {
              throw new Error('This document was edited in another tab. Export any open edits through the editor’s File menu, then reload.');
            }
            active.jobId = binding.jobId;
            active.previewType = binding.previewType;
            return true;
          }
          const bytes = new Uint8Array(await blob.arrayBuffer());
          if (!isCurrent()) return false;
          const loaded = await bridge.load(binding.filename, bytes);
          active = { ...binding, sourceHash, draftVersion, sourceStored, savedRevision: loaded.revision, documentId: loaded.documentId };
          onStatus('ready');
          return true;
        } catch (error) { onStatus('error', error); throw error; }
      });
    },
    clear(isCurrent = () => true) {
      return serialize(async () => {
        if (!isCurrent()) return false;
        await flushCurrent({ settle: true });
        if (!isCurrent()) return false;
        active = null;
        return true;
      });
    }
  };
}
