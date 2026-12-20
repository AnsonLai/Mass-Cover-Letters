import { importModule, withTimeLimit } from './time-limit.js?v=audit-3';

// Loaded only when someone adds a PDF. Other users download nothing extra.
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/5.4.149/';
const STALLED = 'the PDF reader stopped responding, so check your connection and try again';
let library = null;

function loadLibrary() {
  library ??= importModule(`${PDFJS}pdf.min.mjs`).then(pdfjs => {
    pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS}pdf.worker.min.mjs`;
    return pdfjs;
  }).catch(error => {
    // Let the next file try again instead of keeping a failed load.
    library = null;
    throw error;
  });
  return library;
}

// PDFs store positioned lines, not paragraphs. A gap clearly wider than the page's
// usual line spacing marks a new paragraph, so double-spaced text stays together.
export function pageText(items) {
  const lines = [];
  let line = null;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    if (item.str) {
      line ??= { text: '', y: item.transform[5], height: item.height || 10 };
      line.text += item.str;
    }
    if (item.hasEOL && line) {
      if (line.text.trim()) lines.push(line);
      line = null;
    }
  }
  if (line?.text.trim()) lines.push(line);
  const gaps = lines.slice(1).map((next, index) => Math.abs(lines[index].y - next.y));
  const usual = [...gaps].sort((left, right) => left - right)[Math.floor((gaps.length - 1) / 2)];
  return lines.map(({ text, height }, index) => {
    if (!index) return text;
    // Spacing beyond about double is a paragraph break even when every gap is that wide.
    const spacing = Math.min(usual, height * 2.4);
    return (gaps[index - 1] > spacing * 1.3 ? '\n\n' : '\n') + text;
  }).join('').trim();
}

// Returns the text, or throws an error whose message completes "Skipped this file: …".
export async function readPdfText(blob, load = loadLibrary) {
  let pdfjs;
  try {
    pdfjs = await load();
  } catch {
    throw new Error('the PDF reader could not load, so check your connection or update your browser');
  }
  const task = pdfjs.getDocument({
    data: new Uint8Array(await blob.arrayBuffer()),
    isEvalSupported: false, cMapUrl: `${PDFJS}cmaps/`, cMapPacked: true, verbosity: 0
  });
  try {
    // Opening waits for the reader's worker file, which can also stall.
    const pdf = await withTimeLimit(task.promise, STALLED);
    const pages = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await withTimeLimit(pdf.getPage(number), STALLED);
      pages.push(pageText((await withTimeLimit(page.getTextContent(), STALLED)).items));
    }
    return pages.filter(Boolean).join('\n\n');
  } catch (error) {
    if (error?.message === STALLED) throw error;
    throw new Error(error?.name === 'PasswordException' ? 'it is password-protected' : 'the PDF could not be opened');
  } finally {
    // A stalled worker may never confirm that it stopped, so do not wait for it.
    Promise.resolve(task.destroy()).catch(() => {});
  }
}
