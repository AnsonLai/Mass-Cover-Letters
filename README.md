# Application Station

Application Station helps you turn one strong base cover letter into many job-specific applications quickly.

## What It Can Do

- Tailor a single base `.docx` cover letter for each job posting you add.
- Optionally tailor your resume for each job too.
- Use your Experience Bank to bring relevant examples into letters, resumes and application answers.
- Draft answers to application questions using a resume or letter, with an optional job description.
- Add optional tailoring preferences under Settings → Additional instructions; they save locally and apply to future cover letters and resumes.
- Work job-by-job while keeping everything organized in one session.
- Preview results directly in the browser before exporting.
- Export one result at a time or all results as a ZIP.

## How You Use It

1. Start the app locally.
2. Enter your Gemini API key in the UI.
3. Upload your base cover letter (`.docx`).
4. Optionally upload:
   - Resume (`.docx`)
   - Past letters, reviews or project notes in the Experience Bank
5. Add a job description.
   - Company and role are optional.
   - You can paste just the full job post and fill details later.
6. Choose output mode:
   - `Direct Edits`: clean final text
   - `Track Changes`: revision-style redlines
7. Generate, review in preview, then export.

## Application Questions

Upload a resume or letter, then paste one question per line in **Application Questions**. Choose **Generate Answers**, review each response, and replace any [bracketed prompts] with details from your own experience before copying.

Questions and edited answers save in this browser for each job. If you start without a job, your draft moves to the first job you add. Removing that job also deletes its draft after confirmation. If another tab changes the source documents, reload before generating again.

## Experience Bank

Drop past cover letters, project notes, performance reviews or writing samples into **Experience Bank**. You can select multiple DOCX, PDF, plain text (.txt) and Markdown (.md or .markdown) files. The app skips files already in your bank and says why it skipped anything else. Scanned and password-protected PDFs can’t be read. The PDF reader downloads from cdnjs the first time you add a PDF, and your PDF is read in the browser. Open **Review uploaded files** to remove individual files or clear all uploads. The primary cover letter and resume still require DOCX.

Choose **Save to Experience Bank** after checking an answer and filling in its bracketed prompts. This saves a separate copy in this browser. Later edits and deleting the original job leave the saved copy intact. Open **Saved answers** to review, edit or remove it. An answer saved exactly as Gemini wrote it is labelled until you edit it or choose **Mark as checked**, and Gemini is told to rely on it only where your own documents agree. **Clear uploaded files** leaves saved answers intact. **Clear All Data** deletes the whole bank, so export a backup first.

Saving an edited answer adds a new version and keeps the old one listed. When two answers to the same question are nearly the same, only the newest is used for generation, and the other is labelled as an older version. Both are used if they name different employers or people. Editing an answer in the bank replaces it.

Optional examples are selected in the browser for each job or set of questions. The app stores sample text and saved answers in IndexedDB and builds a local BM25 search index when needed. Collections of up to 30,000 characters are sent in full, apart from near-duplicates. For larger collections, the app picks the best matches for each question, then fills the remaining space with other passages. Gemini receives this text, with the file names, during generation. Saved answers include the question they answered, which Gemini is told to treat as context only. Searching requires no embedding service or additional API calls.

### Back up your Experience Bank

Open **Export or import bank** and choose **Export backup**. Keep the JSON file private. Backups that contain PDFs need this version of the app or later. The file contains the original bank files, including any comments and metadata, and the questions and answers you explicitly saved for reuse. Your API key, base letter, resume, jobs and draft answers stay out of the backup.

Choose **Import backup** in another browser or on another computer to merge the contents. The app skips identical files and answers that differ only in spacing. It checks the entire backup before saving anything. If a file in the backup can’t be read, the app names it and imports the rest. Earlier DOCX-only backups still work.

## Typical Workflow

- Add multiple job descriptions.
- Generate tailored outputs per job from the same base files.
- Switch between cover letter and resume previews.
- If using tracked changes, accept all changes in-preview when ready.
- Export individual files or everything as a ZIP package.

## Run Locally

```bash
python -m http.server 8002
```

Then open `http://localhost:8002`.

## V2 secondary trial

The main tool at `index.html` starts with the lightweight preview. Power users can enable **Settings → Document preview → Enable document editing (beta)**. Only then, when a document opens, does the app download WordCraft's WebAssembly editor (about 28 MB to download, 69 MB unpacked). The preference saves in this browser. Turning editing off saves the active document and removes the editor; saved manual changes remain visible in the lightweight preview and are included in individual and bulk exports. The existing `wordcraft-demo.html` URL remains available with the same setting.

Deploy the checked-in `vendor/wordcraft/` bundle alongside the app. It includes the patched editor and its WebAssembly file (69 MB; GitHub refuses files over 100 MB); the default lightweight mode does not load that editor. The patch and native build script are in `vendor/wordcraft-patches/` and `scripts/build-wordcraft.ps1`. Do not replace the patched bundle with the stock release: it lacks the draft-saving bridge.

Autosave waits for about 900 ms of idle typing, with a five-second maximum wait during continuous typing. Switching documents, disabling editing, and exporting force a save. Closing or reloading the page while editor changes are pending triggers the browser’s leave-page warning; the app does not rely on an asynchronous save during unload. Tailoring reuses source paragraph inspection across jobs, detects changed source bytes, and gives every job its own mutable document so concurrent jobs cannot affect each other.

Before publishing, verify the editing toggle on the hosted subpath and confirm the editor's JavaScript and WebAssembly assets load only when needed. Browser integration instructions are in `tests/wordcraft-demo-integration.md`.

## Notes

- Your session persists in the browser (files/results in IndexedDB, lightweight preferences in localStorage).
- The DOCX engine uses the checked-in 0.9.0 bundle under `vendor/docx-redline/0.9.0`; include it when serving or deploying the app. Browser and Node checks use the same release.
- Edits that cannot preserve revision fidelity are refused. Skipped edits and list-conversion warnings appear in the job details for review.

## Tests

```bash
node --test tests/*.test.mjs
node tests/run-tests.mjs
python tests/application-questions.py
```

The Application Questions browser test requires Python Playwright and Chrome. It uses local DOCX fixtures and mocked Gemini responses.

DOCX fixture tests currently require `jszip` locally or in the sibling `Docx Redline JS` checkout. That checkout is used only to construct fixtures, not to load the engine.

## License

MIT (`LICENSE`).
