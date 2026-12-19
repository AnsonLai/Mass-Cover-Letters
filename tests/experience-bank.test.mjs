import test from 'node:test';
import assert from 'node:assert/strict';
import { createSampleSearch, retrieveJobSamples, sameAnswer } from '../experience-bank.js';

test('each job gets its own excerpts from one cached index, including late evidence', () => {
  const letters = [{
    storageKey: 'old',
    text: 'Organized an archive of historic manuscripts. '.repeat(1600) +
      '\n\nI built a weekly Excel dashboard for payroll.'
  }];
  const answers = [{ id: 'a', question: 'Describe your leadership for Acme', answer: 'I coached eleven seasonal hires.' }];
  const getSearch = createSampleSearch();
  const search = getSearch(letters, answers);
  assert.equal(getSearch(letters, answers), search);
  const first = retrieveJobSamples(search, { role: 'Analyst', description: 'Excel and payroll' });
  const second = retrieveJobSamples(search, { role: 'Leadership', description: 'Mentoring' });
  assert.match(first, /dashboard/);
  assert.doesNotMatch(first, /seasonal hires/);
  assert.match(second, /seasonal hires/);
  assert.doesNotMatch(second, /Acme|dashboard/);
  const combined = search(['Microsoft Office Suite', 'Leadership']);
  assert.deepEqual(combined.savedAnswers, [answers[0].answer]);
  assert.equal(combined.sampleLettersText.length, 1);
  assert.ok(combined.sampleLettersText[0].includes('dashboard'));
  assert.deepEqual(getSearch(letters, [])(['Leadership']).savedAnswers, []);
  assert.deepEqual(getSearch([], answers)(['Leadership']).sampleLettersText, []);
  assert.deepEqual(getSearch([], [])(['Leadership']), { sampleLettersText: [], savedAnswers: [] });
});

test('answer duplicate checks ignore spacing but preserve changes to facts', () => {
  assert.ok(sameAnswer('I led\ntwo teams.', '  I led two  teams. '));
  assert.ok(!sameAnswer('I led two teams.', 'I led three teams.'));
});
