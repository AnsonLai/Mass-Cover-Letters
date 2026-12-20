import { createDuplicateFilter, createLocalIndex, isShortText } from './local-retrieval.js?v=bank-fixes';
import { readPdfText } from './pdf-reader.js?v=bank-fixes';

export const SAVED_ANSWERS_KEY = 'samples:saved-answers';
export const sampleTextKey = storageKey => `${storageKey}:text`;

export function bankFileType(name) {
  if (typeof name !== 'string') return '';
  if (/\.docx$/i.test(name)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (/\.pdf$/i.test(name)) return 'application/pdf';
  if (/\.txt$/i.test(name)) return 'text/plain';
  if (/\.(md|markdown)$/i.test(name)) return 'text/markdown';
  return '';
}

function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* Older Windows apps save Western text as Windows-1252. */ }
  // Mostly valid UTF-8 with a damaged byte stays UTF-8. Reading it as Windows-1252 would garble every accent.
  const lenient = new TextDecoder('utf-8').decode(bytes);
  const special = lenient.match(/[^\0-\x7f]/gu) || [];
  const damaged = special.filter(char => char === '\ufffd').length;
  if (special.length - damaged > damaged) return lenient;
  // Text in another legacy encoding is mostly high bytes, and would decode to nonsense.
  const high = bytes.filter(byte => byte > 0x7f).length;
  if (high > 3 && high > bytes.length * 0.2) {
    throw new Error('its text encoding is not supported, so save it as UTF-8');
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

// Errors complete the sentence "Skipped this file: …".
export async function readBankText(file, name, loadParagraphs, loadPdf = readPdfText) {
  const type = bankFileType(name);
  if (!type) throw new Error('it is not a DOCX, PDF, TXT or Markdown file');
  let text;
  if (type === 'application/pdf') {
    text = (await loadPdf(file)).trim();
    if (!text) throw new Error('it has no readable text and may be a scan');
    return text;
  }
  if (type.startsWith('text/')) {
    text = decodeText(new Uint8Array(await file.arrayBuffer())).trim();
    if (/[\0-\x08\x0e-\x1f\x80-\x9f]/.test(text)) throw new Error('it is not a plain text file');
  } else {
    try {
      text = (await loadParagraphs(file, name)).map(p => p.text.trim()).filter(Boolean).join('\n\n');
    } catch {
      throw new Error('the Word file could not be opened');
    }
  }
  if (!text) throw new Error('it has no text');
  return text;
}

// A bracketed detail the applicant still has to fill in. A lone bracket is ordinary text.
export const PROMPT_PATTERN = /\[[^\[\]]+\]/g;
export const hasUnfinishedPrompt = value => value.search(PROMPT_PATTERN) !== -1;

export function normalizedAnswer(value) {
  return value.trim().replace(/\s+/g, ' ').normalize('NFC');
}

// The same wording is one answer. Short replies such as "Six years." depend on their question.
export function answerKey({ question, answer }) {
  const text = normalizedAnswer(answer);
  return isShortText(text) ? `${normalizedAnswer(question || '').toLowerCase()}\n${text}` : text;
}

export function sameAnswer(left, right) {
  return answerKey(left) === answerKey(right);
}

// Entries saved before dates were recorded count as older, in the order they were added.
function newestFirst(answers) {
  return [...answers].reverse().sort((left, right) => (right.savedAt || 0) - (left.savedAt || 0));
}

const answerRecord = ({ id, question, answer }) => ({
  id, text: answer, hint: question || '', group: `question:${normalizedAnswer(question || '').toLowerCase()}`
});

// IDs of answers that a newer, nearly identical version replaces when generating.
let versions;
export function olderVersions(answers) {
  if (versions?.answers !== answers) {
    const isNew = createDuplicateFilter();
    const older = newestFirst(answers).filter(item => !isNew(answerRecord(item)));
    versions = { answers, ids: new Set(older.map(item => item.id)) };
  }
  return versions.ids;
}

export function isAnswerSaved(answers, entry) {
  return answers.some(item => sameAnswer(item, entry) && !olderVersions(answers).has(item.id));
}

// Always later than every saved answer, even if this computer's clock moved back.
const nextSavedAt = answers => answers.reduce((latest, item) => Math.max(latest, (item.savedAt || 0) + 1), Date.now());

// Adds a version. Saving an earlier version again makes it the newest.
export function saveAnswer(answers, { question, answer, unreviewed }) {
  if (isAnswerSaved(answers, { question, answer })) return answers;
  const entry = { question, answer, savedAt: nextSavedAt(answers), ...(unreviewed && { unreviewed: true }) };
  const existing = answers.find(item => sameAnswer(item, entry));
  if (!existing) return [...answers, { id: crypto.randomUUID(), ...entry }];
  return answers.map(item => item === existing ? { ...item, savedAt: entry.savedAt } : item);
}

// An edit gets a new ID, so a draft already using the old wording is not accepted.
export function editAnswer(answers, id, answer) {
  if (!answers.some(item => item.id === id)) throw new Error('This answer is no longer in your bank.');
  return answers.map(item => item.id === id
    ? { id: crypto.randomUUID(), question: item.question, answer, savedAt: nextSavedAt(answers) } : item);
}

export function markAnswerChecked(answers, id) {
  return answers.map(item => {
    if (item.id !== id) return item;
    const { unreviewed, ...checked } = item;
    return checked;
  });
}

// Stays well inside the prompt's context limit, with room for labels and questions.
const BANK_CHARS = 30000;
const MAX_QUESTION_CHARS = 500;
const MAX_ANSWER_LABEL_CHARS = 14000;
const MAX_FILE_LABEL_CHARS = 6000;
const MAX_FILE_NAME_CHARS = 100;

// Questions, file names and separators sit outside the text budget, so limit them too.
function withinLabelLimit(items, labelLength, limit) {
  let used = 0;
  return items.filter(item => (used += labelLength(item)) <= limit);
}

// Only optional material is ranked. Original and current documents have their
// own prompt fields. Only the newest of several near-identical answers to one
// question, or uploads with one file name, is sent.
export function createSampleSearch() {
  let previous;
  return (letters, answers) => {
    if (previous?.letters === letters && previous.answers === answers) return previous.search;
    const recentAnswers = newestFirst(answers);
    const index = createLocalIndex([
      ...recentAnswers.map((item, turn) => ({ ...answerRecord(item), turn })),
      ...[...letters].reverse().map((letter, turn) => ({
        turn, id: letter.storageKey, text: letter.text, group: letter.fileName && `file:${letter.fileName.toLowerCase()}`
      }))
    ]);
    const search = queries => {
      const excerpts = new Map();
      for (const { id, text, gap } of index.search(queries, { maxChars: BANK_CHARS })) {
        excerpts.set(id, excerpts.has(id) ? `${excerpts.get(id)}\n\n${gap ? '(…)\n\n' : ''}${text}` : text);
      }
      const included = withinLabelLimit(recentAnswers.filter(item => excerpts.has(item.id)),
        item => Math.min((item.question || '').length, MAX_QUESTION_CHARS) + 100, MAX_ANSWER_LABEL_CHARS);
      const files = withinLabelLimit(letters.filter(letter => excerpts.has(letter.storageKey)).reverse(),
        letter => Math.min((letter.fileName || '').length, MAX_FILE_NAME_CHARS) + 20, MAX_FILE_LABEL_CHARS).reverse();
      return {
        // The file name helps tell a review or project note from the applicant's own letter.
        sampleLettersText: files.map(letter =>
          (letter.fileName ? `File: ${letter.fileName.slice(0, MAX_FILE_NAME_CHARS)}\n` : '') + excerpts.get(letter.storageKey)),
        savedAnswers: included.map(item => ({
          question: (item.question || '').slice(0, MAX_QUESTION_CHARS),
          answer: excerpts.get(item.id),
          ...(item.unreviewed && { unchecked: true })
        }))
      };
    };
    previous = { letters, answers, search };
    return search;
  };
}

export function retrieveJobSamples(search, job) {
  const { sampleLettersText, savedAnswers } = search([job.role || '', job.description || '']);
  return [
    ...savedAnswers.map(({ question, answer, unchecked }) =>
      `Saved application answer${unchecked ? ' (unchecked AI draft)' : ''}\nQuestion (context only): ${question}\nAnswer: ${answer}`),
    ...sampleLettersText
  ].join('\n\n---\n\n');
}
