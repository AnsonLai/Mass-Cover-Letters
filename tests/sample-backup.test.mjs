import test from 'node:test';
import assert from 'node:assert/strict';
import { exportSamples, readSampleBackup } from '../sample-backup.js';
import { hasUnfinishedPrompt, readBankText } from '../experience-bank.js';
import { pageText, readPdfText } from '../pdf-reader.js';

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

test('an unreadable file is named and the rest of the backup still imports', async () => {
  const files = ['good.txt', 'damaged.docx', 'later.txt'].map(fileName => ({ fileName, blob: new Blob([fileName]) }));
  const backup = await exportSamples(files, [{ question: 'Q', answer: 'A.' }]);
  const result = await readSampleBackup(backup, [], [], async (blob, name) => {
    if (name === 'damaged.docx') throw new Error('bad zip');
    return blob.text();
  });
  assert.deepEqual(result.letters.map(item => item.fileName), ['good.txt', 'later.txt']);
  assert.deepEqual([result.unreadable, result.answers.length, result.skipped], [[{ fileName: 'damaged.docx', reason: 'bad zip' }], 1, 0]);
  await assert.rejects(exportSamples([{ fileName: 'gone.txt', blob: null }], []), /gone\.txt/);
});

test('backups keep save dates and cap dates from a fast clock', async () => {
  const entry = (answer, savedAt) => ({ question: 'Q', answer, savedAt });
  const backup = await exportSamples([], [entry('Old.', 1000), entry('Undated.'), entry('Future.', Date.now() + 1e9)]);
  const { answers } = await readSampleBackup(backup, [], [], null);
  assert.equal(answers[0].savedAt, 1000);
  assert.deepEqual(answers[1], { question: 'Q', answer: 'Undated.' });
  assert.ok(answers[2].savedAt <= Date.now());
});

test('backups keep the unchecked label and short replies to different questions', async () => {
  const reply = (question, unreviewed) => ({ question, answer: 'Six years.', unreviewed });
  const backup = await exportSamples([], [reply('Python?', true), reply('Java?'), reply('Go?', 'yes')]);
  const { answers } = await readSampleBackup(backup, [], [reply('Java?')], null);
  assert.deepEqual(answers, [{ question: 'Python?', answer: 'Six years.', unreviewed: true }, { question: 'Go?', answer: 'Six years.' }]);
});

test('older Windows and UTF-16 text is read, and unsupported encodings are explained', async () => {
  const read = bytes => readBankText(new Blob([new Uint8Array(bytes)]), 'notes.txt');
  const bytes = text => [...text].map(char => char.charCodeAt(0));
  // Some Node versions decode curly quotes in this encoding wrongly, so the browser suite covers those.
  assert.equal(await read([...bytes('I led caf'), 0xe9, ...bytes(' teams')]), 'I led caf\u00e9 teams');
  const utf16 = [...'Led teams'].flatMap(char => [char.charCodeAt(0), 0]);
  assert.equal(await read([0xff, 0xfe, ...utf16]), 'Led teams');
  assert.equal(await read([0xfe, 0xff, 0, ...utf16.slice(0, -1)]), 'Led teams');
  assert.equal(await read([0x43, 0x61, 0x66, 0xe9]), 'Caf\u00e9');
  const broken = [...new TextEncoder().encode('It\u2019s the caf\u00e9 rota'), 0xe9, 0x20, 0x41];
  assert.equal(await read(broken), 'It\u2019s the caf\u00e9 rota\ufffd A');
  // Russian in Windows-1251 would otherwise turn into nonsense.
  await assert.rejects(read([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0]), /save it as UTF-8/);
  await assert.rejects(read([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, ...bytes('x'.repeat(40))]), /plain text/);
});

test('PDF text keeps paragraphs, and unreadable PDFs say why', async () => {
  const line = (str, y, hasEOL = true) => ({ str, hasEOL, height: 10, transform: [1, 0, 0, 1, 0, y] });
  const items = [line('I led ', 700, false), line('two teams', 700), line('for years.', 688), line('', 688), line('Then a move.', 650)];
  assert.equal(pageText([{ type: 'mark' }, ...items]), 'I led two teams\nfor years.\n\nThen a move.');
  const page = (...ys) => pageText(ys.map((y, i) => line(`L${i}`, y)));
  assert.equal(page(700, 688, 676, 658, 646), 'L0\nL1\nL2\n\nL3\nL4');
  assert.equal(page(700, 676, 652, 628), 'L0\nL1\nL2\nL3', 'double spacing is not a paragraph break');
  assert.equal(page(700, 660), 'L0\n\nL1');
  let destroyed = 0;
  const library = (pages, error) => async () => ({ getDocument: () => ({
    promise: error ? Promise.reject(error) : Promise.resolve({
      numPages: pages.length, getPage: async n => ({ getTextContent: async () => ({ items: pages[n - 1] }) })
    }),
    destroy: async () => { destroyed += 1; }
  }) });
  const read = load => readBankText(new Blob(['%PDF']), 'review.PDF', null, file => readPdfText(file, load));
  assert.equal(await read(library([[line('One.', 1)], [], [line('Two.', 1)]])), 'One.\n\nTwo.');
  await assert.rejects(read(library([[], []])), /may be a scan/);
  await assert.rejects(read(library([], Object.assign(new Error(), { name: 'PasswordException' }))), /password-protected/);
  await assert.rejects(read(library([], new Error('bad xref'))), /could not be opened/);
  await assert.rejects(read(async () => { throw new Error('offline'); }), /check your connection/);
  assert.equal(destroyed, 4);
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

test('a PDF reader that stops responding is given up on', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = { promise: new Promise(() => {}), destroy: () => new Promise(() => {}) };
  const reading = readPdfText(new Blob(['%PDF']), async () => ({ getDocument: () => stalled }));
  const failure = assert.rejects(reading, /stopped responding/);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30000);
  await failure;
});
