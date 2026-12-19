import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSamples, readSampleBackup } from '../sample-backup.js';
import { hasUnfinishedPrompt, readBankText } from '../experience-bank.js';

test('previous DOCX-only backups still import into the Experience Bank', async () => {
  const old = { format: 'application-station.samples', version: 1,
    letters: [{ fileName: 'past.docx', docx: btoa('example') }], answers: [] };
  const result = await readSampleBackup(new Blob([JSON.stringify(old)]), [], [], file => file.text());
  assert.equal(result.letters[0].text, 'example');
});

test('bank text extraction supports UTF-8 notes and rejects empty, binary and unknown files', async () => {
  assert.equal(await readBankText(new Blob(['  Café team  ']), 'Notes.TXT'), 'Café team');
  assert.equal(await readBankText(new Blob(['# Project']), 'notes.markdown'), '# Project');
  for (const [name, value] of [['empty.md', ' '], ['binary.txt', 'a\0b'], ['bad.pdf', 'text']]) {
    await assert.rejects(readBankText(new Blob([value]), name));
  }
});

test('backup merges by file content and answer text, preserving same-name revisions', async () => {
  const fileName = 'Past letter.docx';
  const first = { fileName, blob: new Blob(['original']) };
  const second = { fileName, blob: new Blob(['edited'.repeat(10000)]) };
  const old = { answer: 'Assigned shifts.', question: 'Scheduling?' };
  const fresh = { question: 'Budget?', answer: 'I tracked expenses.' };
  const file = await exportSamples([first, second, second], [old, fresh, fresh]);
  const merged = await readSampleBackup(file, [first], [{ ...old, answer: 'Assigned  shifts.' }], blob => blob.text());
  assert.equal(merged.skipped, 4);
  assert.deepEqual(merged.answers, [fresh]);
  assert.equal(merged.letters.length, 1);
  assert.equal(merged.letters[0].text, await second.blob.text());
});

test('rejects unrelated files, unsupported versions and unfinished answers', async () => {
  const base = JSON.parse(await (await exportSamples([], [])).text());
  for (const input of [{}, { ...base, version: 99 }, { ...base, answers: [{ question: 'When?', answer: '[date]' }] }]) {
    await assert.rejects(readSampleBackup(new Blob([JSON.stringify(input)]), [], [], null));
  }
});

test('only a complete bracketed prompt counts as unfinished', () => {
  for (const value of ['[Which team?]', 'I led [number] people.']) assert.equal(hasUnfinishedPrompt(value), true);
  for (const value of ['0] to 10', 'range [0', 'array[]', 'Done.']) assert.equal(hasUnfinishedPrompt(value), false);
});
