import { hasUnfinishedPrompt } from './experience-bank.js?v=bank-fixes';

export function attachAnswerSave({ field, tools, question, save, isSaved }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'answer-save-button secondary-btn mini-btn';
  button.setAttribute('aria-live', 'polite');
  const status = document.createElement('span');
  status.className = 'answer-save-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  tools.append(button, status);

  let saving = false;
  let message = '';
  const answer = () => field.value.trim();
  function refresh() {
    const value = answer();
    const saved = Boolean(value && isSaved(question, value));
    button.textContent = saving ? 'Saving…' : saved ? '✓ Saved' : 'Save to Experience Bank';
    button.title = hasUnfinishedPrompt(value) ? 'Replace bracketed prompts before saving.' :
      saved ? 'Saved in your Experience Bank' : 'Save this answer for future applications in this browser';
    button.disabled = saving || !value || hasUnfinishedPrompt(value) || saved;
    status.textContent = message;
  }
  field.addEventListener('input', () => {
    message = '';
    refresh();
  });
  button.addEventListener('click', async () => {
    const value = answer();
    if (saving || !value || hasUnfinishedPrompt(value) || isSaved(question, value)) return;
    saving = true;
    message = '';
    refresh();
    try {
      message = await save(question, value) || '';
      if (answer() !== value) message = 'Previous answer saved.';
    } catch (error) {
      message = error.name === 'ConflictError' ? 'Another tab made changes. Reload before saving.' : error.message || 'Could not save. Please try again.';
    } finally {
      saving = false;
      refresh();
    }
  });
  refresh();
  return refresh;
}
