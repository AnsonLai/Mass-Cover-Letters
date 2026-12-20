# Frontend state audit, round 3

Audited at commit `260ce72` on 2026-12-19, after the fixes from the [Experience Bank audit](frontend-state-audit-experience-bank.md) were merged. It covers the whole app, with most attention on code added since then: editing saved answers, PDF support, duplicate checks and answers that wait for document changes.

**Status:** findings 1 to 12 are fixed. See [Fixes completed](#fixes-completed). The [smaller issues](#smaller-issues) and two [later fixes](#later-fixes) are fixed too. The findings, tables and line links describe the audited commit, before the fixes.

**How findings were checked.** "Reproduced" means it happened in headless Chrome on `index.html`, with synthetic documents, mocked Gemini and an isolated profile. `wordcraft-demo.html` loads the same code but was not run. "By reading" means the code path is clear but was not run. Unlike last time, the real WordCraft editor was loaded and typed into for findings 4 and 11.

**How combinations were counted.** Each count reduces the variables to the categories that matter. "Possible" is the product of those categories. "Valid" is what the design intends.

## Findings, most serious first

| # | Finding | Trigger | Evidence |
| --- | --- | --- | --- |
| 1 | The app will not load in a tab that holds unsaved question text | Browser storage is full, then reload | Reproduced |
| 2 | One outside file that never responds locks or blocks the whole app | A CDN request hangs instead of failing | Reproduced |
| 3 | A draft is reported as saved, then disappears | Its job was removed, or all data cleared, in another tab | Reproduced |
| 4 | Undo Accept deletes later edits without asking | Accept changes, edit the letter, then undo | Reproduced in WordCraft |
| 5 | Generation is impossible when the browser blocks storage | Cookies and site data are blocked | Reproduced |
| 6 | Answers drafted while the same job is being tailored are thrown away | Generate Answers during Generate | Reproduced |
| 7 | Export or Generate blames another tab that does not exist | Another save in this tab lands at the same moment | Reproduced |
| 8 | Leaving the page loses work without a warning | Close or reload during generation, answers or a failed draft save | Reproduced |
| 9 | Text typed into a saved answer can be lost | Typing during the save, or a failed Clear All Data | Reproduced |
| 10 | Saving the name form erases a company name that was just filled in | The form is open when generation finishes | Reproduced |
| 11 | The editor's save error and Retry button are replaced by a reassuring message | Any document action while saving is failing | Reproduced in WordCraft |
| 12 | In the tour, Enter on Skip or Back goes forward | Keyboard use | Reproduced |
| 13 | Smaller issues, listed at the end | Various | Mixed |

### 1. The app will not load in a tab that holds unsaved question text

When a draft save fails, the app keeps a copy for that tab. On reload, startup writes the copy back to storage ([main.js:1315](main.js#L1315)). If that write fails too, the error stops startup completely.

In the test, every reload showed no jobs, no documents and a disabled Questions tab. Clear All Data was refused with "Wait for the current document action to finish", although no action was running. A new tab loaded normally, but closing the stuck tab destroys the only copy of the text.

**Fix:** if the copy cannot be written, load the app anyway and show the text as an unsaved draft. Let Clear All Data run after a failed startup.

### 2. One outside file that never responds locks or blocks the app

A request that fails quickly is handled. One that hangs is not, because `import()` and page-level files have no time limit. How long a hang lasts in practice depends on the browser and network. The tests held each request open.

| When | File that hangs | Result |
| --- | --- | --- |
| Page load | Preview stylesheet, Google Fonts, JSZip or the donation button ([index.html:71](index.html#L71), [428](index.html#L428), [484](index.html#L484)) | The app's script never starts. Settings did not open |
| Adding a PDF | The PDF reader ([pdf-reader.js:6](pdf-reader.js#L6)) | Everything is locked, including switching tabs. After 10 simulated minutes the "Reading file…" message had gone but the lock had not |
| Uploading a letter | The preview library ([docx-engine.js:672](docx-engine.js#L672)) | The letter is saved, then the app stays locked |
| Generating | The preview library | The job is saved and shows Completed, but the app says "Generation already running" until reload |

**Fix:** add a time limit to these imports. Release the lock once the document is saved, and draw the preview afterwards. Load the page-level files with `defer` or `async`, or serve them from the repository.

### 3. A draft is reported as saved, then disappears

A draft save checks only the draft's own version, not whether its job still exists ([main.js:1247](main.js#L1247)). If no draft was saved before, the check passes.

- **Job removed in tab A, question typed in tab B:** tab B said "Draft saved in this browser." After a reload the text was gone, with no recovery panel. It stays in storage where nothing can reach it.
- **Clear All Data in tab A, question typed in tab B:** the text was written back to storage after the user had cleared everything.
- **First job added in tab A, question typed with no job in tab B:** the draft was saved, then hidden. By reading, it reappears only once every job is removed.

**Fix:** in the same transaction, check that the session still contains the job. If not, keep the text on screen and say why it was not saved.

### 4. Undo Accept deletes later edits

Undo restores the version from before Accept and removes the edits saved since ([main.js:2727](main.js#L2727)). The test accepted changes, typed in the editor, waited for "Edits saved in this browser" and clicked Undo. The edits were deleted with no question, and Undo cannot be undone.

**Fix:** if edits exist since Accept, ask first, as Application Questions does before replacing edited answers.

### 5. Generation is impossible when storage is blocked

The app is meant to work without browser storage, and says so. But the check for a validated key reads only from storage ([main.js:675](main.js#L675)). With storage blocked, a letter and job could be added and the key was reported as validated. The label still said "Not validated", and Generate asked for validation again. There is no way out.

**Fix:** also remember the validated key in memory for the visit.

### 6. Answers drafted while the same job is being tailored are thrown away

Application Questions uses the job's tailored documents. Finishing generation changes them, so the completed answers are rejected ([main.js:1741](main.js#L1741)). The app allows both to start, and the Gemini request has already been made. Answers for a different job were kept.

**Fix:** refuse to start answers while that job is being generated, and the reverse, with a message. Keeping the answers with a note that newer documents exist would also work.

### 7. Export or Generate blames another tab

Both read documents, then compare the stored session with the current one ([main.js:3187](main.js#L3187), [main.js:3357](main.js#L3357)). A save from the same tab can finish between the two steps. The message then tells the user to reload, which would end a running batch.

Renaming a job at the same moment caused it in 5 of 32 export attempts and 2 of 32 generate attempts. All 5 export cases used files padded by 8 MB, which take longer to check. Normal-sized files never failed on export. By reading, exporting finished jobs during a batch has the same risk each time another job saves.

**Fix:** run the read and comparison inside the session queue, as drafting answers already does.

### 8. Leaving the page loses work without a warning

Only unsaved bank edits and WordCraft edits ask before leaving ([main.js:3414](main.js#L3414)). Reloading during generation or during an answer request gave no prompt, and the request was lost. Closing a tab whose draft had failed to save also gave no prompt, and the text was gone afterwards.

**Fix:** extend the existing check to cover `isRunning`, pending answer requests and drafts that have not been stored.

### 9. Text typed into a saved answer can be lost

- **Typing during the save:** the field stays editable and typing turns Save back on ([main.js:1483](main.js#L1483)). Text typed before the save finished was discarded. A second click then reported "Another tab made changes", which was false. The window is normally one storage write.
- **Failed Clear All Data:** open edits are forgotten before the clear succeeds ([main.js:2255](main.js#L2255)). When the clear failed, the next change to the list closed the editor and dropped the text. The leave-page warning no longer covers it either.

**Fix:** make the field read-only while saving, and forget edits only after the clear succeeds.

### 10. Saving the name form erases a filled-in company name

Generation fills in a blank company or role. If the name form was already open, it still shows the old blank, and saving writes both fields ([main.js:2235](main.js#L2235)). In the test the company became "Acme", then saving a new role erased it.

**Fix:** save only the fields the user changed.

### 11. The editor hides its own save error

Every document action ends by re-enabling the editor, which resets its status ([wordcraft-preview.js:263](wordcraft-preview.js#L263)). With saving blocked, Accept was correctly refused. The editor's note then changed from "Browser storage is full" to "Edits save automatically in this browser", and Retry disappeared. The error came back within 4.5 seconds, and no edits were lost.

**Fix:** leave an error in place when editing is re-enabled.

### 12. Enter in the tour always goes forward

The tour handles Enter for the whole page ([tour.js:229](tour.js#L229)). Enter on Skip Tour moved from step 1 to step 2, and Enter on Back moved from step 2 to step 3. By reading, Space and Escape work as expected.

**Fix:** ignore Enter when a tour button has focus.

## State machines: added or changed since the last audit

| Machine | Variables | Valid / possible | Problem transitions |
| --- | --- | --- | --- |
| Question draft | Stored version (none, saved), on-screen version (same, saving, failed), recovery copy (none, own, conflicting), job (live, removed), `moving` | 13 / 72: a removed job should never own a draft | Removed job → "saved" (#3). Failed → reload stops startup (#1). Failed → closed tab (#8) |
| Answer request | Drafting, same job generating, document lock | 6 / 8: drafting and generating the same job should not overlap | Overlap ends in rejection (#6). The wait for a document change is only as short as that change (#2) |
| Saved answer editor | Edit text (none, unchanged, changed), saving, row still exists | 5 / 12 | Changed while saving (#9). Text on screen but no longer tracked (#9) |
| Saved answer versions | Dated, unchecked, older | 8 / 8 | No fault found |
| Save-answer button | `saving`, text (empty, unfinished, finished), already saved | 8 / 12: empty or unfinished text cannot count as saved | No fault found |
| Experience Bank file | List entry, stored file, readable text | 3 / 8: absent, complete, or present but unreadable | An unreadable file is not marked in the list (#13) |
| PDF reader | Not loaded, loading, loaded, failed | 3 / 4: failed returns to not loaded | Loading has no time limit (#2) |
| Backup import and export | `aria-busy`, document lock | 4 / 4 | No fault found. See [Corrections](#corrections-to-the-last-audit) |
| Storage protection | Requested or not | 2 / 2 | No fault found. A refusal is ignored on purpose |

## State machines: existing app, rechecked

| Machine | Variables | Valid / possible | Problem transitions |
| --- | --- | --- | --- |
| Startup | Script running, stage (loading, ready, failed) | 4 / 6: a stage past loading needs the script | Script never runs (#2). Failed has no exit within the tab (#1) |
| App lock | `sessionReady`, `isRunning`, `changingDocumentEditing`, `pendingDocumentMutations` | 5 / 16: loading, idle, or one owner | Owners exclude each other, but a stalled preview never releases the lock (#2) |
| Job status | Eight statuses, `isRunning` | 13 / 16: in-progress statuses need a run | Saved as Completed while the run never ends (#2) |
| Session writes | `sessionReady`, revision current or stale, queue busy | 5 / 8 | Reads outside the queue see a mismatch (#7) |
| Base letter and resume | Filename, paragraphs, stored file, `unreadable` | 4 / 16 each | Earlier fix holds |
| DOCX engine | Not loaded, loading, loaded, failed | 3 / 4 | Earlier fix holds for failures. Its CDN fallbacks have no time limit (by reading) |
| Gemini request | Waiting, backing off, reading, finished | All four have a deadline | Earlier fix holds. There is still no Cancel button |
| API key | Input (empty, unsaved, saved), validation (none, match, other), pending | 7 / 18 | Validated but never recognised when storage is blocked (#5) |
| Accept and Undo | Backup flag, backup file, edits made since | 4 / 8: flag and file agree | Undo drops the edits (#4) |
| Job name form | Editing ID (none, selected, other, removed), form visible | 3 / 8 | Stale blank overwrites a new name (#10). Switching jobs drops typed text (#13) |
| Selected job and tab | Job ID (none, live, removed), three tabs, resume available | 10 / 18 | Guarded. Clicks during a document change are ignored with no message |
| Leaving the page | Work in progress (none, generation, answers, unsaved draft, bank edit, editor edit), prompt shown | 6 / 12: a prompt whenever work would be lost | Three kinds of work give no prompt (#8) |
| WordCraft status | Document (none, ours, other), unsaved edits, five status messages | 9 / 30 | Failed saving → "save automatically" (#11) |
| WordCraft startup | No editor, starting, open, failed | 4 / 4 | Its first request has no time limit (by reading, [wordcraft-preview.js:154](wordcraft-preview.js#L154)) |
| Preview engine | Standard or WordCraft, editor (none, starting, open, error), Questions open | 7 / 16 | A failed editor close when opening Questions is still not caught (by reading) |
| Setup checklist | Four flags, plus four progress steps per tab | 12 / 16 each | Earlier fixes hold |
| Progress strip | Visible, `isRunning` | 2 / 4 | Any status message hides it during a run (#13) |
| Tour | Inactive, or one of its steps | One active tour at most | Enter ignores the focused button (#12) |
| Menus, sidebar, welcome, theme, toast, mascot | Local flags and timers | See the original audit | No new fault found, by reading |

## Smaller issues

All fixed. Each test is in `tests/state-regressions.py`, fails on the audited commit and passes on both entry pages.

| Issue found | Change | Regression check |
| --- | --- | --- |
| Adding a job during generation hid the progress strip. | Other messages appear only as toasts while the strip is showing. | `test_progress_stays_visible_while_adding_a_job` |
| A typed job name was lost after selecting another job. | Each job keeps its own open name form until it is saved or cancelled. | `test_typed_names_survive_selecting_another_job` |
| Adding the first job discarded answers being drafted. | The app asks you to wait, and keeps the job text in the form. | `test_first_job_waits_for_standalone_answers` |
| An unreadable Experience Bank file showed only its name. | It says "couldn't be read", like the base letter and resume. | `test_unreadable_bank_file_is_marked` |
| The version link did not wait for answers being drafted. | It waits, as it does for generation. | `test_version_link_waits_for_answers` |
| A different file opened inside WordCraft was not reported, and blocked export. | The editor says the file is not saved here and offers "Return to application document". It asks before discarding unsaved changes. A file without unsaved changes no longer blocks export. | `test_other_file_in_editor_can_be_left` (real editor), `tests/wordcraft-session.test.mjs` |
| A document that loaded after its time limit replaced the selected one. | The editor stays locked until the late load finishes, then puts the selected document back. | `test_late_editor_load_is_undone` (real editor) |

## Later fixes

Two issues from the state machine tables were fixed after the editor upgrade. Each test fails before the fix and passes on both entry pages.

| Issue found | Change | Regression check |
| --- | --- | --- |
| If the editor could not close its document when Questions opened, the error went unhandled and the document stayed open behind the Questions panel. | The app returns to that document and says "Couldn’t switch documents. Your edits remain open", as it already did when switching jobs. | `test_failed_editor_close_keeps_the_document` (real editor) |
| Choosing a job or tab during a document change did nothing and said nothing. | A message says to wait for the document action to finish, then try again. | `test_selection_during_a_document_change_explains` |

## Fixes completed

| # | Change | Regression check |
| --- | --- | --- |
| 1 | Text that storage still refuses opens as an unsaved draft, and the tab keeps its copy. The next edit saves it once there is room. If startup fails for another reason, Clear All Data works and other actions say to reload. | `test_full_storage_does_not_block_loading`, `test_clear_all_works_after_failed_startup` |
| 2 | Loading a library, opening a PDF and starting WordCraft each stop waiting after 30 seconds. The app unlocks once a document is saved, without waiting for the standard preview. Files from other sites no longer hold up startup. | `test_stalled_outside_files_do_not_block_startup`, `test_stalled_pdf_reader_unlocks`, `test_stalled_preview_does_not_lock`, `tests/sample-backup.test.mjs` |
| 3 | A draft is saved only if its job still exists, or, for a draft with no job, only if there are still no jobs. Otherwise the message says what changed in the other tab, and the text is offered again after a reload. | `test_draft_for_removed_job_is_not_reported_saved`, `test_clear_all_is_final_for_other_tabs`, `test_standalone_draft_is_not_hidden_by_new_job`, `tests/document-store.test.mjs` |
| 4 | Undo Accept asks first if the document was edited after accepting. | `test_undo_accept_asks_before_deleting_edits`, and by hand in WordCraft |
| 5 | A validated key that the browser refuses to store works until the page closes. The message says the key was not saved. | `test_generation_without_browser_storage` |
| 6 | A job is either being tailored or being answered. Starting the second one explains what to wait for. In a batch, each job frees up when its own documents are done. Other jobs are unaffected. | `test_answers_wait_for_the_same_job` |
| 7 | Export and Generate read and compare inside the session queue, so this tab cannot save in between. | `test_own_saves_are_not_blamed_on_another_tab` |
| 8 | Leaving asks first during generation, during an answer request and when a draft is not stored. This includes every draft when the browser blocks storage. Clear All Data does not ask twice. | `test_leaving_warns_about_work_in_progress` |
| 9 | A saved answer's row is locked until its save finishes, even if the list is redrawn. Clear All Data forgets open edits only after it succeeds. | `test_saved_answer_is_locked_while_saving`, `test_failed_clear_keeps_open_edits` |
| 10 | The name form saves only the fields the user changed. Untouched fields update when generation fills in a name. | `test_rename_keeps_names_filled_in_by_a_run` |
| 11 | A save error and its Retry button stay until a save succeeds or nothing is left to save. | `test_editor_keeps_its_save_error`, which uses the real editor |
| 12 | Enter presses the focused tour button. With no button focused, it still moves forward. | `test_tour_buttons_handle_enter` |

All 18 browser tests fail on the audited commit and pass after the fixes, on both entry pages.

Two page files changed for finding 2. The preview stylesheet link was removed, because that address returns "not found" and never supplied any styles. The donation button's script cannot load without holding up the page, so it is now a plain link to the same address in the same colours.

## Corrections to the last audit

- It said a local change during a backup export could wrongly blame another tab. The read always starts before any later save, so that cannot happen. Finding 7 is the case that does.
- It said the older WordCraft code was read but not run. The editor now loads, saves and recovers from a failed save in these tests.

## Behaviour kept on purpose

- Redo All, and Generate on a finished job, replace edits without asking.
- Removing or editing a saved answer, or removing a bank file, rejects answers being drafted from it.
- A real conflict with another tab still needs a reload.
