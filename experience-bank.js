import { createLocalIndex } from './local-retrieval.js';

export const SAVED_ANSWERS_KEY = 'samples:saved-answers';
export const sampleTextKey = storageKey => `${storageKey}:text`;

export function bankFileType(name) {
  if (typeof name !== 'string') return '';
  if (/\.docx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (/\.txt$/i.test(name)) return 'text/plain';
  if (/\.(md|markdown)$/i.test(name)) return 'text/markdown';
  return '';
}

export async function readBankText(file, name, loadParagraphs) {
  const type = bankFileType(name);
  if (!type) throw new Error('Choose DOCX, TXT or Markdown files.');
  if (!type.startsWith('text/')) {
    return (await loadParagraphs(file, name)).map(p => p.text.trim()).filter(Boolean).join('\n\n');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()).trim();
  if (!text || text.includes('\0')) throw new Error('Choose a nonempty UTF-8 text file.');
  return text;
}

// A bracketed detail the applicant still has to fill in. A lone bracket is ordinary text.
export const PROMPT_PATTERN = /\[[^\[\]]+\]/g;
export const hasUnfinishedPrompt = value => value.search(PROMPT_PATTERN) !== -1;

export function normalizedAnswer(value) {
  return value.trim().replace(/\s+/g, ' ').normalize('NFC');
}

export function sameAnswer(left, right) {
  return normalizedAnswer(left) === normalizedAnswer(right);
}

// Only optional material is ranked. Original and current documents have their
// own prompt fields. The question is a local search hint, never applicant evidence.
export function createSampleSearch() {
  let previous;
  return (letters, answers) => {
    if (previous?.letters === letters && previous.answers === answers) return previous.search;
    const records = [
      ...letters.map(letter => ({ id: letter.storageKey, text: letter.text })),
      ...answers.map(item => ({ id: item.id, text: item.answer, hint: item.question }))
    ];
    const index = createLocalIndex(records);
    const answerIds = new Set(answers.map(item => item.id));
    const search = queries => {
      const sampleLettersText = [];
      const savedAnswers = [];
      for (const { id, text } of index.search(queries, { maxChars: 10000 })) {
        (answerIds.has(id) ? savedAnswers : sampleLettersText).push(text);
      }
      return { sampleLettersText, savedAnswers };
    };
    previous = { letters, answers, search };
    return search;
  };
}

export function retrieveJobSamples(search, job) {
  const { sampleLettersText, savedAnswers } = search([job.role || '', job.description || '']);
  return [
    ...sampleLettersText,
    ...savedAnswers.map(answer => `Saved application answer:\n${answer}`)
  ].join('\n\n---\n\n');
}
