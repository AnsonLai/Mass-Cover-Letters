# Experience Bank improvements

**Status:** all six are done. These were the smaller concerns from the December 2026 review. The four main ones (corrected answers, the size cutoff, losing the bank, and missing questions) were fixed first.

| # | Improvement | What was done |
| --- | --- | --- |
| 1 | Other people's experience | Letter and resume prompts now carry the same rule as the question prompt. Excerpts are grouped by file and include the file name, so a review can be told from a letter. |
| 2 | Duplicate uploads | Files already in the bank are skipped by content. Different files with the same name both stay. |
| 3 | Encodings and skipped files | UTF-16 and Windows-1252 text is read. Every skipped file is named with a reason. |
| 4 | Editing saved answers | **Edit** replaces the entry. Older near-identical versions are labelled. Saving an earlier version again makes it the newest. |
| 5 | Unedited AI drafts | A reminder appears when saving, and the entry is labelled until it is edited or marked as checked. The label survives backups, and Gemini is told to trust the applicant's own documents first. |
| 6 | PDF support | PDFs are read in the browser. Scanned, damaged and password-protected files are rejected with a reason. |

## Decisions made

The plan suggested these, and they can still be changed:

- Editing an answer in the bank replaces it. Saving from a draft still adds a version.
- Unedited AI drafts get a reminder and a label, with no confirmation step.
- The PDF reader is pdf.js 5.4.149, loaded from cdnjs only when someone adds a PDF. The original plan was a local copy. Loading it this way matches how the app already loads JSZip, and adds nothing to the repository. The trade-off is that adding a PDF needs a connection.

## Also changed

Short replies such as "Six years." now count as duplicates only when the question matches too. Before this, the same reply to two questions could be saved or sent only once.

An independent review of the first four fixes found that near-copies stating different facts, such as another employer, could be dropped. Now a near-copy is dropped only when it answers the same question, has the same file name, or adds no new words. Two nearly identical answers to one question count as versions, and the list labels the older one, unless they name different employers or people. Then both are used.

Hands-on testing in a browser then led to these changes:

- Messages wrap and stay up longer, so skip reasons can be read on a phone.
- Reloading with an unsaved edit in the bank asks first.
- A stale tab gives advice that fits the Experience Bank.
- In a large bank, uploads and saved answers share leftover space.

## Known limits

- An employer's name is recognised only inside a sentence. If it comes first, an older near-identical answer to the same question may be treated as a replaced version.
- Very short Windows-1252 notes with many accents are rejected with advice to save them as UTF-8.
- Files that differ only in line endings or spacing count as different files.

## Still to check

- A real Gemini run on a review that names two people, to confirm it credits the right one.
- Text in other legacy encodings, such as Windows-1251 or Shift-JIS, is rejected with advice to save it as UTF-8.
- Reading scanned PDFs would need text recognition, which is not planned.
