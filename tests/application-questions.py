"""Run with python tests/application-questions.py. Requires Playwright and Chrome."""

import base64
import json
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
SAVED = {"question": "Leadership?", "answer": "I assigned shifts."}
QUESTIONS = "Office experience?\nLeadership?"
EDIT = "I led the onboarding workshop."


def upload(page, variant):
    path = ROOT / f"tests/fixtures/wordcraft-export-{variant}.docx"
    page.set_input_files("#resumeFileInput", path)
    expect(page.locator("#resumeFileMeta")).to_contain_text(path.name)


def answer(route, first="First answer"):
    payload = {"answers": [first, "[How did you lead the team?]"]}
    route.fulfill(json={"candidates": [{"content": {"parts": [{"text": json.dumps(payload)}]}}]})


def run(browser):
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    calls, errors = [], []

    def intercept(route):
        url = urlsplit(route.request.url)
        if url.hostname == "localhost":
            path = (ROOT / (url.path.lstrip("/") or "index.html")).resolve()
            if path.is_relative_to(ROOT) and path.is_file():
                mime = "text/javascript" if path.suffix in (".js", ".mjs") else None
                return route.fulfill(path=path, content_type=mime)
        if url.hostname == "generativelanguage.googleapis.com":
            calls.append(route)
            return
        route.abort()

    context.route("**/*", intercept)
    init = """for (const [key, value] of Object.entries({
      welcomeSeen:'1', onboardingDismissed:'1', geminiApiKey:'abcdef',
      apiKeyValidation:JSON.stringify({fingerprint:'abcdef:6:cdef'})
    })) localStorage.setItem('coverLetterAi.' + key, value);
    window.docx = {async renderAsync() {}};
    """
    context.add_init_script(init)
    page = context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(6000)
    page.goto("http://localhost/")
    page.click("#previewQuestionsBtn")
    page.click("#settingsBtn")
    page.click("#onboardingBtn")
    next_step = page.locator('[data-tour-action="next"]')
    next_step.click()
    expect(page.locator(".tour-popover h3")).to_have_text("Build your Experience Bank")
    next_step.click()
    expect(page.locator(".tour-popover")).to_contain_text("Import backup")
    next_step.click()
    expect(page.locator(".tour-popover")).to_contain_text("Save to Experience Bank")
    page.click('[data-tour-action="skip"]')
    question = page.locator(".questions-form textarea").first
    field = page.locator(".question-results textarea").first
    submit = page.locator(".questions-form button").first
    status = page.locator(".questions-form [role=status]").first

    def start():
        with page.expect_request("**/*:generateContent"):
            submit.click()
        expect(submit).to_be_disabled()

    question.fill(QUESTIONS)
    page.reload()
    expect(question).to_have_value(QUESTIONS)
    upload(page, "a")
    expect(page.locator("#onboardingHint")).to_contain_text("3/4")
    start()
    upload(page, "b")
    answer(calls.pop())
    expect(status).to_contain_text("changed")
    expect(field).to_have_count(0)

    start()
    answer(calls.pop())
    expect(page.locator("#onboardingHint")).to_contain_text("4/4")
    save = page.locator(".answer-save-button").last
    expect(save).to_be_disabled()
    expect(page.locator("#savedAnswersPanel")).to_be_hidden()
    prompt = "[How did you lead the team?]"
    expect(page.locator(".answer-highlights mark")).to_have_text(prompt)
    page.get_by_role("button", name="Fill in detail").click()
    assert page.evaluate("document.activeElement.value.substring(document.activeElement.selectionStart, document.activeElement.selectionEnd)") == prompt
    page.keyboard.insert_text("I assigned shifts.")
    expect(page.locator(".answer-highlights mark")).to_have_count(0)
    expect(page.locator(".question-results textarea").last).to_have_value("I assigned shifts.")
    expect(save).to_be_enabled()
    save.click()
    expect(save).to_have_text("✓ Saved")
    expect(page.locator("#savedAnswersPanel summary")).to_have_text("Saved answers (1)")
    field.fill(EDIT)
    page.reload()
    expect(field).to_have_value(EDIT)
    expect(save).to_be_disabled()
    expect(save).to_have_text("✓ Saved")
    dialogs = []
    def dismiss(dialog):
        dialogs.append(dialog.message)
        dialog.dismiss()

    page.on("dialog", dismiss)
    submit.click()
    assert len(dialogs) == 1 and not calls
    expect(field).to_have_value(EDIT)

    page.fill("#jobDescriptionInput", "Manage onboarding")
    page.click("#addJobBtn")
    expect(page.locator(".job-item-main")).to_have_count(1)
    page.reload()
    expect(field).to_have_value(EDIT)
    page.click(".job-item-remove")
    page.click("#clearApplicationsBtn")
    assert len(dialogs) == 3
    expect(field).to_have_value(EDIT)
    page.remove_listener("dialog", dismiss)
    page.on("dialog", lambda dialog: dialog.accept())

    # Simulate the selected application's tailored files, distinct from the uploaded resume.
    page.set_input_files("#baseFileInput", ROOT / "tests/fixtures/wordcraft-export-b.docx")
    expect(page.locator("#baseFileMeta")).to_contain_text("export-b")
    page.set_input_files("#sampleFilesInput", ROOT / "tests/fixtures/wordcraft-export-a.docx")
    expect(page.locator(".question-sources")).to_contain_text("Experience Bank (1 file)")
    page.set_input_files("#sampleFilesInput", [
        {"name": "review.txt", "mimeType": "text/plain", "buffer": b"Trained six colleagues."},
        {"name": "project.md", "mimeType": "text/markdown", "buffer": b"## Support\nReduced wait times."}
    ])
    expect(page.locator(".question-sources")).to_contain_text("Experience Bank (3 files)")
    boxes = page.evaluate("""['.question-input textarea','.question-tools'].map(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return [rect.top, rect.bottom];
    })""")
    assert boxes[0] == boxes[1]
    page.click(".sample-backup summary")
    with page.expect_download() as download:
        page.click("#exportSamplesBtn")
    backup = download.value.path().read_bytes()
    payload = json.loads(backup)
    assert set(payload) == {"format", "version", "files", "answers"}
    assert payload["answers"][0].pop("savedAt") > 0
    assert payload["answers"] == [SAVED]
    assert len(payload["files"]) == 3
    assert base64.b64decode(payload["files"][0]["content"]) == (ROOT / "tests/fixtures/wordcraft-export-a.docx").read_bytes()
    assert b"abcdef" not in backup and b"Manage onboarding" not in backup

    fresh = browser.new_context(viewport={"width": 1440, "height": 900})
    fresh.route("**/*", intercept)
    fresh.add_init_script(init)
    restored = fresh.new_page()
    restored.on("pageerror", lambda error: errors.append(str(error)))
    restored.goto("http://localhost/")
    restored.click(".sample-backup summary")
    expect(restored.locator("#exportSamplesBtn")).to_be_disabled()
    expect(restored.locator("#importSamplesBtn")).to_be_enabled()
    def import_backup(content):
        restored.set_input_files("#importSamplesInput", {
            "name": "backup.json", "mimeType": "application/json", "buffer": content
        })
    broken = json.loads(backup)
    broken["answers"].append({"question": "When?", "answer": "[date]"})
    import_backup(json.dumps(broken).encode())
    report = restored.locator("#sampleBackupStatus")
    expect(report).to_contain_text("Import failed")
    expect(restored.locator("#exportSamplesBtn")).to_be_disabled()
    damaged = json.loads(backup)
    damaged["files"].append({"fileName": "bad.docx", "content": "!!!"})
    import_backup(json.dumps(damaged).encode())
    expect(report).to_have_text("Added 3 files and 1 saved answer. Skipped “bad.docx” (it is damaged).")
    import_backup(backup)
    expect(report).to_contain_text("already saved")
    restored.reload()
    expect(restored.locator("#samplesFileMeta")).to_contain_text("3 files")
    expect(restored.locator("#savedAnswersPanel summary")).to_have_text("Saved answers (1)")
    restored.click("#previewQuestionsBtn")
    restored.fill(".questions-form textarea", QUESTIONS)
    with restored.expect_request("**/*:generateContent"):
        restored.click(".question-tools button")
    expect(restored.locator(".question-tools button")).to_be_disabled()
    imported = calls.pop()
    evidence = json.loads(imported.request.post_data_json["contents"][0]["parts"][0]["text"])
    assert evidence["savedAnswers"] == [SAVED]
    assert "JOB_A_ORIGINAL" in evidence["sampleLetters"][0]
    assert any(text.endswith("\nTrained six colleagues.") for text in evidence["sampleLetters"])
    assert "Reduced wait times." in evidence["sampleLetters"][2]
    answer(imported)
    expect(restored.locator(".question-results textarea")).to_have_count(2)
    fresh.close()
    page.evaluate("""async () => {
      const store = await (await import('/document-store.js')).createDocumentStore();
      const snapshot = await store.getJson('session:state');
      const job = snapshot.jobs[0];
      const blob = await (await fetch('/tests/fixtures/wordcraft-export-a.docx')).blob();
      await store.putBlob(job.storage.resultKey, blob);
      await store.putBlob(job.storage.resumeResultKey, blob);
      store.close();
    }""")
    start()
    request = calls.pop()
    sources = json.loads(request.request.post_data_json["contents"][0]["parts"][0]["text"])
    assert all("JOB_A_ORIGINAL" in sources[key] for key in ("currentCoverLetter", "currentResume"))
    assert all("JOB_B_ORIGINAL" in sources[key] for key in ("coverLetter", "resume"))
    assert "JOB_A_ORIGINAL" in sources["sampleLetters"][0]
    assert sources["savedAnswers"] == [SAVED]
    assert EDIT not in str(sources["savedAnswers"])
    request.fulfill(status=400, json={"error": {"message": "mock error"}})
    expect(status).to_contain_text("400")

    other = context.new_page()
    other.goto("http://localhost/")
    expect(other.locator("#resumeFileMeta")).to_contain_text("export-b")
    upload(other, "a")
    submit.click()
    expect(status).to_contain_text("another tab")
    assert not calls
    page.reload()
    expect(field).to_have_value(EDIT)
    start()
    calls.pop().fulfill(status=400, json={"error": {"message": "mock error"}})
    expect(status).to_contain_text("400")
    expect(field).to_have_value(EDIT)
    start()
    answer(calls.pop(), "Replacement")
    expect(field).to_have_value("Replacement")
    other.reload()
    other.click("#previewQuestionsBtn")
    other_field = other.locator(".question-results textarea").first
    expect(other_field).to_have_value("Replacement")
    other_field.fill("Newer saved draft")
    expect(other.locator(".questions-form small")).to_have_text("Draft saved in this browser.")
    field.fill("My conflicting edit")
    expect(page.locator(".questions-form small")).to_contain_text("Another tab")
    page.reload()
    expect(field).to_have_value("Newer saved draft")
    restore = page.get_by_role("button", name="Restore my edits")
    expect(restore).to_be_visible()
    page.reload()
    restore.click()
    expect(field).to_have_value("My conflicting edit")
    page.reload()
    expect(field).to_have_value("My conflicting edit")
    expect(restore).to_have_count(0)
    other_field.fill("Unsent changes before job removal")
    expect(other.locator(".questions-form small")).to_contain_text("Another tab")
    page.click(".job-item-remove")
    expect(page.locator(".job-item-main")).to_have_count(0)
    other.reload()
    other.click("#previewQuestionsBtn")
    recovery = other.locator("#questionsPanel > section textarea")
    assert "Unsent changes before job removal" in recovery.input_value()
    expect(other.locator(".job-item-main")).to_have_count(0)
    page.reload()
    expect(question).to_have_value("")
    expect(field).to_have_count(0)
    # A reusable answer is an independent copy, separate from the job and uploads.
    page.click("#bankFiles summary")
    page.get_by_role("button", name="Remove review.txt").click()
    expect(page.locator("#samplesFileMeta")).to_contain_text("2 files")
    page.click("#clearSamplesBtn")
    expect(page.locator("#clearSamplesBtn")).to_be_disabled()
    page.reload()
    # Both tailoring requests use the saved evidence. The old question is local only.
    page.click("#previewCoverLetterBtn")
    page.fill("#jobDescriptionInput", "Lead a team and assign shifts.")
    page.click("#addJobBtn")
    expect(page.locator(".job-item-main")).to_have_count(1)
    page.click("#runSelectedBtn")
    expect(page.locator("#runSelectedBtn")).to_be_disabled()
    for _ in range(100):
        if len(calls) == 2:
            break
        page.wait_for_timeout(50)
    assert len(calls) == 2
    for _ in range(2):
        route = calls.pop()
        text = route.request.post_data_json["contents"][0]["parts"][0]["text"]
        assert "Question (context only): Leadership?\nAnswer: I assigned shifts." in text
        route.fulfill(json={"candidates": [{"content": {"parts": [{"text": json.dumps({
            "recommendation": "Mock output", "operations": []
        })}]}}]})
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    page.click("#previewQuestionsBtn")
    page.click("#savedAnswersPanel summary")
    expect(page.locator("#savedAnswersPanel li")).to_have_count(1)
    question.fill(QUESTIONS)
    start()
    request = calls.pop()
    sources = json.loads(request.request.post_data_json["contents"][0]["parts"][0]["text"])
    assert sources["savedAnswers"] == [SAVED] and sources["sampleLetters"] == []
    answer(request, "I assigned shifts.")
    # The short reply is saved for Leadership only, so it can also be saved for the other question.
    expect(page.locator(".answer-save-button").first).to_be_enabled()
    expect(page.locator(".answer-save-button").last).to_be_disabled()
    page.get_by_role("button", name="Remove saved answer for Leadership?").click()
    expect(page.locator("#savedAnswersPanel")).to_be_hidden()
    expect(page.locator(".answer-save-button").first).to_be_enabled()
    page.reload()
    start()
    request = calls.pop()
    sources = json.loads(request.request.post_data_json["contents"][0]["parts"][0]["text"])
    assert sources["savedAnswers"] == []
    answer(request)
    expect(submit).to_be_enabled()
    assert not errors, errors
    context.close()


if __name__ == "__main__":
    with sync_playwright() as playwright:
        chrome = playwright.chromium.launch(channel="chrome", headless=True)
        run(chrome)
        chrome.close()
    print("PASS Application Questions")
