import { readDraftDocument, saveDraft } from './wordcraft-drafts.js?v=2026-12-11-atomic';

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

class ForeignDocumentError extends Error {
  name = 'ForeignDocumentError';
}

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
        // The user opened another file, so nothing here belongs to the application document.
        if (!state.dirty) {
          if (allowCleanExternal) active = null;
          return;
        }
        throw new ForeignDocumentError('A different file was opened inside WordCraft. Save it through its File menu, or return to your application document.');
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
  async function load(binding, { sourceHash, blob, draftVersion, sourceStored }, isCurrent = () => true) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!isCurrent()) return false;
    const loaded = await bridge.load(binding.filename, bytes);
    active = { ...binding, sourceHash, draftVersion, sourceStored, savedRevision: loaded.revision, documentId: loaded.documentId };
    onStatus('ready');
    return true;
  }
  async function readStored(binding) {
    const stored = await readDraftDocument(store, binding.key, binding.sourceBlob);
    if (binding.requireStoredSource && !stored.sourceStored) {
      throw new Error('This document was removed in another tab. Reload the application list.');
    }
    return stored;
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
          const stored = await readStored(binding);
          if (!isCurrent()) return false;
          if (active?.key === binding.key && active.sourceHash === stored.sourceHash) {
            if (active.draftVersion !== stored.draftVersion) {
              throw new Error('This document was edited in another tab. Export any open edits through the editor’s File menu, then reload.');
            }
            active.jobId = binding.jobId;
            active.previewType = binding.previewType;
            return true;
          }
          return await load(binding, stored, isCurrent);
        } catch (error) { onStatus('error', error); throw error; }
      });
    },
    // Put the application document back after another file replaced it in the editor.
    // Returns false, changing nothing, if that file has unsaved changes.
    restore({ discard = false } = {}) {
      return serialize(async () => {
        if (!active) return true;
        try {
          const state = await bridge.state();
          if (state.documentId === active.documentId) return true;
          if (state.dirty && !discard) return false;
          return await load(active, await readStored(active));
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
