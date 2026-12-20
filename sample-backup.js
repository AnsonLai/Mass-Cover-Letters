import { fingerprintBlob } from './wordcraft-drafts.js?v=2026-12-11-atomic';
import { answerKey, bankFileType, hasUnfinishedPrompt } from './experience-bank.js?v=bank-fixes';

const FORMAT = 'application-station.samples';
const VERSION = 2;

async function encodeDocument(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts = [];
  // Whole groups of three bytes keep padding out of intermediate chunks.
  for (let start = 0; start < bytes.length; start += 24576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(start, start + 24576))));
  }
  return parts.join('');
}

export async function exportSamples(letters, answers) {
  const documents = [];
  for (const { fileName, blob } of letters) {
    if (!blob?.size) throw new Error(`“${fileName}” is missing. Reload, or remove it from your Experience Bank, then export again.`);
    documents.push({ fileName, content: await encodeDocument(blob) });
  }
  // Explicitly allow only portable fields, never session settings or storage IDs.
  return new Blob([JSON.stringify({
    format: FORMAT, version: VERSION, files: documents,
    answers: answers.map(({ question, answer, savedAt, unreviewed }) => ({ question, answer, savedAt, unreviewed }))
  })], { type: 'application/json' });
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export async function readSampleBackup(file, existingLetters, existingAnswers, extractText) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error('Choose a JSON backup exported by Application Station.');
  }
  const files = data?.version === 1 ? data.letters : data?.files;
  if (data?.format !== FORMAT || !Array.isArray(files) || !Array.isArray(data.answers)) {
    throw new Error('Choose an Application Station Experience Bank backup.');
  }
  if (![1, VERSION].includes(data.version)) throw new Error('This backup version is not supported.');
  const letters = [];
  const answers = [];
  const unreadable = [];
  const hashes = new Set();
  if (files.length) {
    for (const { blob } of existingLetters) hashes.add(await fingerprintBlob(blob));
  }
  for (const record of files) {
    const content = data.version === 1 ? record?.docx : record?.content;
    const type = bankFileType(record?.fileName);
    if (!type || !nonempty(content)) {
      throw new Error('The backup contains an invalid Experience Bank file.');
    }
    let reason = 'it is damaged';
    try {
      const bytes = Uint8Array.from(atob(content), char => char.charCodeAt(0));
      const blob = new Blob([bytes], { type });
      const hash = await fingerprintBlob(blob);
      if (hashes.has(hash)) continue;
      const text = await extractText(blob, record.fileName).catch(error => {
        reason = error.message;
        throw error;
      });
      letters.push({ fileName: record.fileName, blob, text });
      hashes.add(hash);
    } catch {
      // One damaged file should not hold back the rest of the backup.
      unreadable.push({ fileName: record.fileName, reason });
    }
  }
  const seen = new Set(existingAnswers.map(answerKey));
  for (const record of data.answers) {
    if (!nonempty(record?.question) || !nonempty(record.answer) || hasUnfinishedPrompt(record.answer)) {
      throw new Error('The backup contains an invalid or unfinished answer.');
    }
    const key = answerKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { question: record.question, answer: record.answer };
    // A clock set ahead on another computer must not outrank later edits here.
    if (record.savedAt > 0) entry.savedAt = Math.min(record.savedAt, Date.now());
    if (record.unreviewed === true) entry.unreviewed = true;
    answers.push(entry);
  }
  const skipped = files.length + data.answers.length - letters.length - answers.length - unreadable.length;
  return { letters, answers, skipped, unreadable };
}
