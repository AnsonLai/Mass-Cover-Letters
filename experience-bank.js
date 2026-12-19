import { createLocalIndex } from './local-retrieval.js';

export const SAVED_ANSWERS_KEY = 'samples:saved-answers';
export const sampleTextKey = storageKey => `${storageKey}:text`;

export function sameAnswer(left, right) {
  const normalize = value => value.trim().replace(/\s+/g, ' ').normalize('NFC');
  return normalize(left) === normalize(right);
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
