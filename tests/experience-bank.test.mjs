import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSampleSearch, retrieveJobSamples, sameAnswer, olderVersions, isAnswerSaved, saveAnswer, editAnswer, markAnswerChecked
} from '../experience-bank.js';
import { MAX_CONTEXT_CHARS } from '../constants.js';

const numbered = (count, text) => Array.from({ length: count }, (_, i) => text(i)).join('\n\n');
// Every passage is distinct, so none is dropped as a copy.
const filler = count => numbered(count, i =>
  `Box ${i} held maps${i}, ledgers${i}, diaries${i}, photographs${i} and letters${i} from parish${i}, labelled by volunteer${i} for shelf${i}.`);

// Longer than a filler passage, so neither fits in the space left at the end by chance.
const dashboard = 'I built a weekly Excel dashboard for payroll that showed overtime, leave balances and late timesheets by site, and the finance director used it to settle staffing questions before each month closed.';
const hires = 'I coached eleven seasonal hires through their first month, paired each one with an experienced colleague, and met them every Friday to talk over problems until they could run a shift without help.';

test('each job gets its own excerpts from one cached index, including late evidence', () => {
  const letters = [{ storageKey: 'old', text: `${filler(600)}\n\n${dashboard}\n\n${hires}` }];
  const answers = [{ id: 'a', question: 'Describe your leadership for Acme', answer: 'I mentored two apprentices.' }];
  const getSearch = createSampleSearch();
  const search = getSearch(letters, answers);
  assert.equal(getSearch(letters, answers), search);
  const first = retrieveJobSamples(search, { role: 'Analyst', description: 'Excel and payroll' });
  const second = retrieveJobSamples(search, { role: 'Leadership', description: 'Mentoring' });
  assert.match(first, /dashboard/);
  assert.doesNotMatch(first, /seasonal hires/);
  assert.match(second, /seasonal hires/);
  assert.doesNotMatch(second, /dashboard/);
  for (const text of [first, second]) assert.ok(text.length < MAX_CONTEXT_CHARS);
  assert.deepEqual(search(['Leadership']).savedAnswers, [{ question: answers[0].question, answer: answers[0].answer }]);
  assert.deepEqual(getSearch(letters, [])(['Leadership']).savedAnswers, []);
  assert.deepEqual(getSearch([], answers)(['Leadership']).sampleLettersText, []);
  assert.deepEqual(getSearch([], [])(['Leadership']), { sampleLettersText: [], savedAnswers: [] });
});

const ORIGINAL = 'I inherited a slow monthly backlog, interviewed five colleagues and built a shared intake form. ' +
  'The team cut processing delays by twenty percent that quarter and kept the process afterwards.';
const sent = (letters, answers, query = 'Improvement?') => createSampleSearch()(letters, answers)([query]);

test('a corrected answer replaces the earlier version, in small and large banks', () => {
  for (const letters of [[], [{ storageKey: 'big', text: filler(600) }]]) {
    for (const corrected of [ORIGINAL.replace('twenty', 'twelve'), ORIGINAL.replace('team cut', 'team did not cut')]) {
      const older = { id: '1', question: 'Q', answer: ORIGINAL };
      const newer = { id: '2', question: 'Q', answer: corrected };
      const texts = answers => sent(letters, answers).savedAnswers.map(item => item.answer);
      assert.deepEqual(texts([older, newer]), [corrected]);
      // An import can append an older entry after a newer one.
      assert.deepEqual(texts([{ ...newer, savedAt: 200 }, { ...older, savedAt: 100 }]), [corrected]);
      assert.deepEqual(texts([{ ...newer, savedAt: 200 }, older]), [corrected]);
    }
  }
});

test('the same story about another employer is kept, even for the same question or file name', () => {
  const story = (employer, count) => `At ${employer} I managed ${count} staff across two sites, planned every weekly roster, ` +
    'handled payroll questions and reported progress to the regional director each month.';
  const answers = texts => texts.map((answer, i) => ({ id: String(i), question: 'Leadership?', answer }));
  const employers = answers([story('Acme Foods', 'twelve'), story('Beta Retail', 'twelve')]);
  assert.equal(sent([], employers).savedAnswers.length, 2);
  assert.equal(olderVersions(employers).size, 0);
  const corrected = answers([story('Acme Foods', 'twelve'), story('Acme Foods', 'nine')]);
  assert.deepEqual([...olderVersions(corrected)], ['0']);
  const files = employers.map(item => ({ storageKey: item.id, fileName: 'letter.docx', text: item.answer }));
  assert.equal(sent(files, []).sampleLettersText.length, 2);
});

test('many saved answers leave room for uploads that did not match', () => {
  const body = key => numbered(6, i => `${key}${i} kept records${key}${i}, wrote notices${key}${i}, booked rooms${key}${i} and ordered supplies${key}${i} for branch${key}${i}.`).replaceAll('\n\n', ' ');
  const answers = Array.from({ length: 90 }, (_, i) => ({ id: `a${i}`, question: `Q${i}`, answer: body(`answer${i}x`) }));
  const letters = Array.from({ length: 60 }, (_, i) => ({ storageKey: `f${i}`, text: body(`file${i}x`) }));
  const { savedAnswers, sampleLettersText } = sent(letters, answers, 'answer3x1');
  assert.ok(savedAnswers.some(item => item.answer.includes('answer3x1')));
  assert.ok(savedAnswers.length > 15 && sampleLettersText.length > 15, `${savedAnswers.length} answers, ${sampleLettersText.length} files`);
});

test('a revised upload replaces the file with the same name, and other near-copies are kept', () => {
  const corrected = ORIGINAL.replace('twenty', 'twelve');
  const file = (storageKey, fileName, text) => ({ storageKey, fileName, text });
  const old = file('old', 'Letter.docx', ORIGINAL);
  assert.deepEqual(sent([old, file('new', 'letter.docx', corrected)], []).sampleLettersText, [`File: letter.docx\n${corrected}`]);
  assert.equal(sent([old, file('new', 'other.docx', corrected)], []).sampleLettersText.length, 2);
  const answer = text => [{ id: '1', question: 'Q', answer: text }];
  assert.equal(sent([old], answer(corrected)).sampleLettersText.length, 1);
  assert.equal(sent([old], answer(ORIGINAL)).sampleLettersText.length, 0);
  const different = [...answer(ORIGINAL), { id: '2', question: 'Another question?', answer: corrected }];
  assert.equal(sent([], different).savedAnswers.length, 2);
  assert.equal(olderVersions(different).size, 0);
});

test('damaged entries and very many answers stay within limits', () => {
  assert.deepEqual(sent([], [{ id: '1', answer: 'Yes.' }, { id: '2', question: null, answer: 'No.' }]).savedAnswers.length, 2);
  const many = Array.from({ length: 400 }, (_, i) => ({ id: String(i), question: `Question ${i}? ${'x'.repeat(400)}`, answer: `Reply ${i}.` }));
  const { savedAnswers } = sent([], many);
  assert.equal(savedAnswers[0].answer, 'Reply 399.');
  assert.ok(retrieveJobSamples(createSampleSearch()([], many), {}).length < MAX_CONTEXT_CHARS);
  const unchecked = many.map((item, i) => ({ ...item, question: `Q${i}?`, unreviewed: true }));
  const files = Array.from({ length: 80 }, (_, i) => ({ storageKey: `f${i}`, fileName: `${i}${'n'.repeat(200)}.txt`, text: `Note${i} ${`word${i} `.repeat(120)}` }));
  const text = retrieveJobSamples(createSampleSearch()(files, unchecked), {});
  assert.ok(text.includes('File: 79') && text.length < MAX_CONTEXT_CHARS, String(text.length));
});

test('short answers keep their questions and are listed newest first', () => {
  const question = 'How many years have you used Python?';
  const answers = [{ id: '1', question, answer: 'Six years.' }, { id: '2', question, answer: 'Seven years.' }];
  assert.deepEqual(sent([], answers).savedAnswers, [{ question, answer: 'Seven years.' }, { question, answer: 'Six years.' }]);
  const text = retrieveJobSamples(createSampleSearch()([], answers), { role: 'Developer' });
  assert.match(text, /Question \(context only\): How many years have you used Python\?\nAnswer: Seven years\./);
  assert.equal(sent([], [{ id: '1', question: 'x'.repeat(5000), answer: 'Yes.' }]).savedAnswers[0].question.length, 500);
});

test('answer duplicate checks ignore spacing but preserve changes to facts', () => {
  const same = (left, right, other = 'Q') => sameAnswer({ question: 'Q', answer: left }, { question: other, answer: right });
  assert.ok(same('I led\ntwo teams.', '  I led two  teams. '));
  assert.ok(!same('I led two teams.', 'I led three teams.'));
  // A short reply means something different under another question. A full answer does not.
  assert.ok(!same('Six years.', 'Six years.', 'Java?'));
  assert.ok(same(ORIGINAL, ORIGINAL, 'Reworded question?'));
});

test('the same short reply is sent once for each question', () => {
  const answers = ['Python?', 'Java?', 'java? '].map((question, i) => ({ id: String(i), question, answer: 'Six years.' }));
  assert.deepEqual(sent([], answers).savedAnswers.map(item => item.question), ['java? ', 'Python?']);
});

test('saving an earlier version again makes it the newest', () => {
  const corrected = ORIGINAL.replace('twenty', 'twelve');
  const [first, second] = [ORIGINAL, corrected].map(answer => ({ question: 'Q', answer }));
  let bank = saveAnswer(saveAnswer([], first), second);
  assert.equal(saveAnswer(bank, second), bank);
  assert.deepEqual([...olderVersions(bank)], [bank[0].id]);
  assert.deepEqual([isAnswerSaved(bank, first), isAnswerSaved(bank, second)], [false, true]);
  bank = saveAnswer(bank, first);
  assert.equal(bank.length, 2);
  assert.deepEqual(sent([], bank).savedAnswers.map(item => item.answer), [ORIGINAL]);
  // A clock set back must not make a new save look old.
  const future = [{ id: 'f', question: 'Q', answer: ORIGINAL, savedAt: Date.now() + 1e9 }];
  assert.deepEqual(sent([], saveAnswer(future, second)).savedAnswers.map(item => item.answer), [corrected]);
});

test('unedited AI drafts are flagged until they are edited or checked', () => {
  const bank = saveAnswer([], { question: 'Q', answer: 'I led a team.', unreviewed: true });
  assert.equal(sent([], bank).savedAnswers[0].unchecked, true);
  assert.match(retrieveJobSamples(createSampleSearch()([], bank), {}), /unchecked AI draft/);
  const edited = editAnswer(bank, bank[0].id, 'I led two teams.');
  assert.notEqual(edited[0].id, bank[0].id);
  for (const items of [edited, markAnswerChecked(bank, bank[0].id)]) {
    assert.equal(items.length, 1);
    assert.equal(sent([], items).savedAnswers[0].unchecked, undefined);
    assert.doesNotMatch(retrieveJobSamples(createSampleSearch()([], items), {}), /unchecked/);
  }
  assert.throws(() => editAnswer(bank, 'gone', 'Text'), /no longer/);
});

test('uploads are sent with their file names, one entry per file', () => {
  const letters = [{ storageKey: 'a', fileName: 'review.docx', text: `${filler(300)}` }, { storageKey: 'b', text: 'Plain.' }];
  const { sampleLettersText } = sent(letters, []);
  assert.equal(sampleLettersText.length, 2);
  assert.match(sampleLettersText[0], /^File: review\.docx\nBox 0 /);
  assert.equal(sampleLettersText[1], 'Plain.');
});
