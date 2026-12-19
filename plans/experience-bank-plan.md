# Experience Bank rename plan

Keep **Optional Sample Letters** for the initial release. Once sample uploads and explicit answer saving both work, give them one home under **Experience Bank**. Keep the uploaded letters and saved answers in their existing IndexedDB records. The rename needs no data migration, re-upload, or re-save.

## Interface and copy

| Location | Proposed copy |
| --- | --- |
| Section heading | Experience Bank |
| Description | Upload past cover letters or save finished application answers. Relevant examples are selected automatically when you draft answers. |
| Upload control | Add sample cover letters (.docx) |
| Upload list action | Clear uploaded letters |
| Answer action beside each editable result | Save to Experience Bank |
| Save confirmation | Answer saved to your Experience Bank. |
| Saved-answer list heading | Saved answers |
| Saved-answer empty state | Finish editing an application answer, then choose Save to Experience Bank to reuse it later. |
| Storage and use note | The bank is stored in this browser. Relevant excerpts may be sent to your AI provider when you generate content. |

Show uploaded letters and saved answers in separate groups. Keep file names and upload counts visible. In the saved-answer group, show the question and a short answer preview, with a keyboard-accessible way to expand the full text and a **Remove answer** action for each entry. If a date is already stored, show it to help distinguish similar entries. If removal fails, retain the entry in the list and announce the failure. On success, announce that the answer was removed and move focus to the next available item or the group heading. Keep the upload clear action scoped to uploaded files.

Save only when the user chooses the save action. Use the text currently visible in the editable answer field, and announce success after storage confirms the write. If the same answer is already saved, show its saved state. Editing an answer in a draft should leave the bank entry intact until the user explicitly saves the edit.

## Rollout and verification

1. Rename the existing section and saved-answer controls together. Update the tour, help, status messages, and accessible labels where they refer to **Optional Sample Letters**. Keep the upload clear label specific to letters.
2. Reopen an existing browser session and verify that uploaded letters, saved answers, and question drafts still appear. Verify the empty states separately in a fresh profile.
3. Generate an answer, edit it, save it, reload, and expand it from the bank. Verify that generating an answer alone adds no entry. Remove the saved answer, reload, and verify that it remains absent and is excluded from future retrieval. Verify that clearing uploads leaves saved answers available.
4. Check keyboard navigation, focus after removal, and status announcements. Simulate a failed save or delete and verify that the UI reflects the stored state.
5. With a controlled generation fixture, verify that browser-local BM25 still selects relevant saved examples automatically and that a removed entry is excluded from the next request. Check that the uploaded-letter workflow continues to work and that the rename adds no vector service or network call for retrieval.
