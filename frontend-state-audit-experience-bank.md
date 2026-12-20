# Frontend state audit: Experience Bank and Application Questions

Audited at commit `83d3854` on 2026-12-19. This follows the [original audit](frontend-state-audit.md) and [fix plan](frontend-state-fix-plan.md). It covers the two new features in depth and rechecks the older machines they touch.

**Status:** all ten findings and the smaller issues are fixed. The findings, tables and line links below describe the audited commit, before the fixes. See [Fixes completed](#fixes-completed).

**How findings were checked.** "Reproduced" means it happened in headless Chrome with synthetic documents, mocked Gemini and an isolated profile. "By reading" means the code path is clear but was not run. At this commit, 109 Node tests, the standalone runner, `tests/application-questions.py` and `tests/phase-three-storage.py` all pass, so none of these findings is caught by a test. The reproductions used the standard preview, not WordCraft.

**How combinations were counted.** Each count reduces the variables to the categories that matter (for example, a version is none, committed or uncommitted). "Possible" is the product of those categories. "Valid" is what the design intends.

## Findings, most serious first

| # | Finding | Trigger | Evidence |
| --- | --- | --- | --- |
| 1 | One failed draft save blocks the draft, and can silently delete it | A storage write fails once | Reproduced |
| 2 | A stalled Gemini response locks the app until reload | Headers arrive, body never finishes | Reproduced |
| 3 | Renaming a job during generation is undone | Save a rename before the run finishes | Reproduced |
| 4 | Generate All redoes finished jobs and deletes their edits without asking | No job is queued, for example one failed and the rest are done | Reproduced |
| 5 | Renaming a job while the page loads empties the Experience Bank | Save before loading finishes, then reload | Reproduced |
| 6 | A failed DOCX engine load sticks and hides the stored base letter | Engine file fails to load once | Reproduced |
| 7 | Saving an answer discards answers being drafted for another job | Save to the bank during a draft request | Reproduced |
| 8 | Finishing the Questions checklist dismisses the cover letter checklist | Complete four steps on the Questions tab | Reproduced |
| 9 | Add Job and Remove can overwrite each other | Both start before either write commits | Reproduced with same-tick clicks |
| 10 | A stray bracket blocks saving an answer with no visible reason | Answer contains a lone `[` or `]` | Reproduced |
| 11 | Smaller issues, listed at the end | Various | By reading |

### 1. One failed draft save blocks the draft

`updateQuestionDraft` assigns the new version to `draft.data` before the write commits ([main.js:1241](main.js#L1241)). If the write fails, every later save expects a version that was never stored, so it fails as a conflict.

- The message changes to "Another tab changed this draft", which is false.
- Generate Answers and Remove Application both refuse to run. Clear Applications and adding the first job use the same version check, so they should refuse too (by reading).
- **Data loss:** if the draft had never been saved, reloading deletes the only recovery copy ([main.js:1297](main.js#L1297)). The test typed a question after one failed write, reloaded, and got an empty field with no recovery panel.
- If an earlier version had been saved, reload correctly offers "Restore my edits".

**Fix:** keep the last committed version separately and use it as the expected version. On restore, never delete a copy whose contents are not in storage.

### 2. A stalled Gemini response locks the app

The 90-second timer is cleared as soon as headers arrive ([cover-letter-ai.js:195](cover-letter-ai.js#L195)), but the body is read afterwards ([cover-letter-ai.js:467](cover-letter-ai.js#L467)). After 12 simulated minutes, the answer form and document generation were both still locked. With no headers at all, the timeout and retries worked and both unlocked. There is no Cancel button in either flow.

**Fix:** keep the timer running until the body is read. A Cancel action would also shorten the normal worst case of three 90-second attempts.

### 3. Renaming a job during generation is undone

`runJob` copies the whole job at the start ([main.js:2708](main.js#L2708)) and writes the whole copy back at the end ([main.js:1784](main.js#L1784)). The test renamed "Example" to "Renamed Co" mid-run. It saved, then reverted to "Example" both on screen and in storage.

Half-typed names are also lost: each status change re-renders the form and resets its inputs ([ui.js:366](ui.js#L366)).

**Fix:** write back only the fields generation owns, and fill in company or role only if they are still blank. Set the form inputs when editing opens, not on every render.

### 4. Generate All redoes finished jobs

If nothing is queued, the batch falls back to every done, partial and failed job ([main.js:2947](main.js#L2947)). With one finished job and one failed job, Generate All sent requests for both. The finished job's saved edits and Undo backup were deleted with no confirmation. Regenerating a single finished job takes the same path. Application Questions does ask before replacing edited answers.

**Fix:** run failed jobs before falling back to finished ones, and confirm when a job has saved edits.

### 5. Renaming a job while the page loads empties the Experience Bank

Jobs are restored first, then documents are parsed, then Experience Bank files are added. Clicking the Cover Letter tab during that window shows the jobs, and saving a rename is not blocked by `sessionReady` ([main.js:2071](main.js#L2071)). The saved session then lists no files. After a reload, the bank showed "No files uploaded". The file contents remain in browser storage, but nothing points to them.

Any later save in the same visit repairs it. The window is short on a fast load and longer with large documents or a slow connection.

**Fix:** make `persistSessionState` refuse to write until `sessionReady` is true, with an exception for restore itself.

### 6. A failed DOCX engine load sticks

`loadEngineDependencies` caches its promise even when it fails ([docx-engine.js:289](docx-engine.js#L289)). In the test, the base letter was still stored but the app showed "No base letter uploaded" beside a "Restored previous session" message. Uploading again failed even after the engine file was reachable. A later save also replaced the filename with `base-cover-letter.docx`.

**Fix:** clear the cache on failure, as `getWordcraftModule` does. Keep the stored filename and show a "couldn't read" state.

### 7. Saving an answer discards another job's draft request

The staleness check includes every saved answer and Experience Bank file ([question-drafts.js:27](question-drafts.js#L27)). The test started answers for job A, switched to job B and saved an answer. Job A's completed response was thrown away with "Documents or job details changed".

**Fix:** for bank changes, keep the result and note that newer material is available. Keep rejecting when the job or its documents change.

### 8. The two checklists share one dismissal

Checklist progress now depends on the open tab ([main.js:987](main.js#L987)), but dismissal is one permanent flag. Finishing the Questions path showed "ready to tailor at scale" and hid the checklist. The Cover Letter tab was then at 1/4 with no base letter. Settings can still reopen it.

**Fix:** store completion per path, or only dismiss automatically on the document path.

### 9. Add Job and Remove can overwrite each other

Both build a full job list before joining the write queue ([main.js:2329](main.js#L2329), [main.js:2412](main.js#L2412)), and Add Job does not take the document lock. When fired together, the removal won and the new job disappeared after its form had been cleared. A person is unlikely to hit this, because the window is one storage write.

**Fix:** compute the list inside the queue, as `changeAnswers` already does for saved answers.

### 10. A stray bracket blocks saving

Saving rejects any `[` or `]` ([answer-save.js:15](answer-save.js#L15)), while highlighting and "Fill in detail" need a matched pair. A lone bracket disables Save with only a tooltip to explain it.

**Fix:** use the same matched-pair pattern in both places.

## State machines: new features

| Machine | Variables | Valid / possible | Problem transitions |
| --- | --- | --- | --- |
| Question draft | `data.version` (none, committed, uncommitted), `pendingVersions`, `recovery`, session copy, `moving` | 7 / 48: empty, saved and saving (each can be moving), plus conflict | Saving → failed has no exit (#1). Failed → reload deletes a never-saved draft (#1) |
| Answer request | `button.disabled`, `input.readOnly`, `results.inert` | 3 / 8: idle, drafting, conflict | Drafting has no exit if the body stalls (#2). Drafting → discarded on any bank change (#7) |
| Save-answer button | `saving`, field contents (empty, unfinished, finished), already saved | 8 / 12: empty or unfinished text can never count as saved | A lone bracket counts as unfinished with no visible prompt (#10) |
| Experience Bank file | Session entry, stored file, stored text | 3 / 8: all present, all absent, or an older entry without text | Saving during load leaves file and text with no entry (#5). An entry with no file is dropped without a message |
| Saved answers | `savedAnswers`, stored list, rendered list version | Memory and storage agree after each queued write | No fault found. Changes are computed inside the queue and duplicates are ignored |
| Backup import and export | `aria-busy`, `pendingDocumentMutations` | 4 / 4: idle, exporting, importing, other change | Import holds the lock. Export does not, so a local change during it can wrongly blame another tab |
| Detached recovery copies | `detachedEdits`, session copies, live job IDs | Copy exists only when its draft cannot accept it | Works for a removed job. #1 is the case that bypasses it |
| First job takes over standalone draft | `questionDrafts` key, `draft.id`, `moving`, two stored keys | One owner at a time | The storage move is atomic. It is blocked if the draft is in the failed state (#1) |

## State machines: existing app, rechecked

| Machine | Variables | Valid / possible | Problem transitions |
| --- | --- | --- | --- |
| App lock | `sessionReady`, `isRunning`, `changingDocumentEditing`, `pendingDocumentMutations` | 5 / 16: loading, idle, or one exclusive owner | The three owners exclude each other correctly. Add Job, rename and removing a saved answer do not take the lock (#3, #5, #9) |
| Job status | Eight statuses, `isRunning` | 13 / 16: the three in-progress statuses need a run | Finishing overwrites newer job details (#3). Done → redone without asking (#4) |
| Session writes | `sessionReady`, revision current or stale, queue idle or busy | 5 / 8 | Writing before ready is reachable (#5). A stale revision needs a reload, by design |
| Base letter and resume | Filename, paragraphs, stored file | 3 / 8 each: absent, complete, or complete with no paragraphs | Stored file with no filename is reachable (#6) |
| DOCX engine cache | Empty, pending, loaded, failed | 3 / 4: failed should return to empty | Failed is permanent until reload (#6) |
| Gemini request | Waiting, backing off, reading body, finished | Every phase should have a deadline | Reading the body has none (#2). Key validation shares the flaw, but only its checklist button stays disabled |
| Job details form | Editing ID (none, selected, other, removed), form visible | 3 / 8 | Any re-render resets typed text (#3). A removed ID can linger, harmlessly |
| Selected job and tab | Job ID (none, live, removed), three tabs, resume available | 10 / 18 | Guarded. Clicks during a document change are ignored without a message |
| Accept and Undo | Backup flag, backup file | 2 / 4 | Saved together, and the flag is rebuilt from storage on load |
| Setup checklist flags | Dismissed, forced open, expanded, toast shown | 12 / 16: the toast implies dismissed | Switching tabs changes the meaning of "complete" (#8) |
| Checklist steps | Four progress bits per tab | 12 / 16: generated implies a job or question | Same as above |
| API key | Input (empty, unsaved, saved), validation (none, match, other), pending | 7 / 18 | Earlier race fix holds |
| Preview engine | Standard or WordCraft, editor (none, starting, open, error), Questions open | 7 / 16 | A failed editor close when opening Questions is not caught. Edits were just saved, so the risk is low |
| Progress strip | Visible, `isRunning` | 2 / 4 | Any status message hides it mid-run |
| Action menus | Visible, ARIA expanded (per menu) | 2 / 4 | Both always change together |
| Sidebar, tour, welcome, toast, mascot | Local flags and timers | See the original audit | No new fault found. Earlier sidebar and Escape fixes hold by reading |
| WordCraft binding and autosave | See the original audit | See the original audit | Read again but not exercised. Its open findings carry over |

## Smaller issues (by reading)

- Retry on a failed job during a batch changes the selection, then does nothing and shows no message.
- If storage rejects newly drafted answers, they are lost. They are never shown, although the request was already paid for.
- A session write that lands while answer sources are being read can cause a false "changed in another tab" error.
- Removing a job during an in-flight rename can save correctly but then show an error, because the rename no longer finds its job.

## Fixes completed

| # | Change | Regression check |
| --- | --- | --- |
| 1 | Each draft remembers the last version storage accepted, and the next save builds on it. Edits queued behind a failed save are saved again automatically. Reload keeps any copy that storage never accepted. Adding the first job also carries over a draft whose last save failed. | `tests/state-regressions.py`, four draft tests |
| 2 | The request timer now covers reading the response body, so a stalled response times out and retries like any other. This also covers key validation. A malformed body still fails at once. | `tests/cover-letter-ai.test.mjs`, two tests |
| 3 | Job updates are applied to the job as it is when the write runs, and each one changes only the fields it owns. A finished run fills in company or role only if they are blank. The name form is filled when it opens, not on every render. | `tests/state-regressions.py`, rename during generation |
| 5 | Session writes are refused until restore finishes. The name form stays open with its text, so it can be saved a moment later. | `tests/state-regressions.py`, rename while loading |
| 4 | The button reads "Redo All" when nothing is queued, with a tooltip saying it replaces edits. It still redoes every job and does not ask first. This was a product decision. | `test_redo_all_is_labelled` |
| 6 | A failed engine load is retried on the next document action. Stored files keep their names and show "couldn't be read". Older Experience Bank files with no stored text stay listed too. | `test_engine_failure_keeps_documents` |
| 7 | Saving an answer no longer rejects a pending draft. Removing a saved answer still does, because the draft may rely on it. The final check and save run in the session queue, so another save in the same tab cannot fall between them. | `test_saving_answer_keeps_other_draft` |
| 8 | Finishing the question steps no longer dismisses the cover letter checklist. | `test_question_steps_keep_letter_checklist` |
| 9 | Add Job, Remove and Clear Applications build the new list inside the session queue. | `test_add_and_remove_together` |
| 11 | Retry during a run or document change explains why it cannot start, and leaves the selection alone. | `test_retry_during_run_explains` |
| 11 | If storage rejects new answers, they are shown as an unsaved draft, saved once more, and kept through a reload. | `test_answers_shown_when_storage_fails` |
| 7, 11 | Adding an Experience Bank file no longer rejects a pending draft, even if the answer arrives mid-upload. The draft waits for an open document change, then checks what changed. Removing a file still rejects it. | `test_bank_files_keep_pending_draft` |
| 10 | Highlighting, saving and backup import share one matched-pair pattern. | `test_lone_bracket_can_be_saved`, `tests/sample-backup.test.mjs` |

The change for 3 also fixes the last item under "Smaller issues". The change for 7 removes the false "changed in another tab" error for writes made in the same tab. Each new test for a finding failed on the code before its fix. There is still no Cancel button, so a fully stalled request takes about four and a half minutes to give up.

## Behaviour kept on purpose

- Redo All, and Generate on a finished job, replace edits without a confirmation.
- Removing a saved answer or Experience Bank file rejects answers being drafted from it.
- A conflict with another tab still rejects new answers, because their sources may have changed.
