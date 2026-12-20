"""Run with python tests/state-regressions.py. Requires Playwright and Chrome.

Covers the findings in frontend-state-audit-experience-bank.md: draft recovery,
renames, queue changes, batch reruns, engine failures, saved answers and setup.
Uses synthetic data and mocked Gemini.
Pass test names or an entry page to run only those.
"""

from functools import partial
import importlib.util
import json
from pathlib import Path
import sys
from threading import Thread
import traceback

from playwright.sync_api import expect, sync_playwright

spec = importlib.util.spec_from_file_location("storage_suite", Path(__file__).with_name("phase-three-storage.py"))
suite = importlib.util.module_from_spec(spec)
spec.loader.exec_module(suite)

ENTRIES = ["index.html", "wordcraft-demo.html"]
DRAFT = ".questions-form textarea"
NOTICE = ".questions-form small"

SETUP = """async ({jobs, samples, legacy, second, bare}) => {
  const {createDocumentStore} = await import('/document-store.js');
  const store = await createDocumentStore();
  const session = await store.getJson('session:state');
  if (!jobs) Object.assign(session, {jobs: [], selectedJobId: ''});
  if (samples) {
    session.sampleDocuments = [{id:'s1', fileName:'bank.txt', storageKey:'sample:source:s1'}];
    await store.putBlob('sample:source:s1', new Blob(['Trained six colleagues.'], {type:'text/plain'}));
    await store.putJson('sample:source:s1:text', 'Trained six colleagues.');
  }
  if (legacy) {
    // Files saved by earlier versions have no stored text.
    session.sampleDocuments = [{id:'old', fileName:'old.docx', storageKey:'sample:source:old'}];
    await store.putBlob('sample:source:old', await store.getBlob('a:result'));
  }
  if (second) {
    session.jobs.push({...session.jobs[0], id:'b', company:'Second', role:'Analyst', status:second, hasAcceptBackup:{}});
    await store.putBlob('b:result', await store.getBlob('a:result'));
  }
  if (bare) {
    Object.assign(session, {baseDocument: {}, resumeDocument: {}});
    for (const key of ['base:source', 'resume:source']) await store.remove(key);
  }
  await store.putJson('session:state', session);
  store.close();
  localStorage.setItem('coverLetterAi.documentEditing', 'false');
  localStorage.setItem('coverLetterAi.welcomeSeen', '1');
}"""
READ = """async key => {
  const {createDocumentStore} = await import('/document-store.js');
  const store = await createDocumentStore();
  const value = await store.getJson(key);
  store.close();
  return value;
}"""


class App:
    def __init__(self, browser, origin, entry, jobs=True, **setup):
        self.url = f"{origin}/{entry}"
        self.held = None
        self.engine_down = False
        self.dialogs = []
        context = browser.new_context(viewport={"width": 1500, "height": 960})
        context.add_init_script(suite.INIT)

        def route_request(route):
            url = route.request.url
            if url == origin + "/seed":
                route.fulfill(body="<html></html>", content_type="text/html")
            elif self.engine_down and "docx-redline" in url:
                route.abort()
            elif self.held is not None and "docx-redline.bundle" in url:
                self.held.append(route)
            elif url.startswith(origin + "/"):
                route.continue_()
            else:
                route.abort()

        context.route("**/*", route_request)
        self.context = context
        self.page = context.new_page()
        self.page.set_default_timeout(15000)
        self.page.on("dialog", lambda dialog: (self.dialogs.append(dialog.message), dialog.accept()))
        self.page.goto(origin + "/seed")
        self.page.evaluate(suite.SEED)
        self.page.evaluate(SETUP, {"jobs": jobs, **setup})

    def wait_ready(self):
        # The button starts enabled in the HTML. The model list shows that startup has begun.
        self.page.wait_for_function("""() => document.querySelector('#modelSelect').options.length > 0
          && !document.querySelector('#previewQuestionsBtn').disabled""")

    def open(self):
        self.page.goto(self.url)
        self.wait_ready()

    def questions(self):
        self.page.click("#previewQuestionsBtn")
        expect(self.page.locator(DRAFT).first).to_be_visible()

    def fail_next_save(self, key):
        self.page.evaluate("key => { window.__failure = {key, operation: 'put'}; }", key)

    def select(self, company):
        self.page.locator(".job-item-main", has_text=company).click()
        expect(self.page.locator("#selectedJobTitle")).to_contain_text(company)

    def respond(self, response):
        self.page.wait_for_function("window.__requests.length > 0")
        self.page.evaluate("""response => {
          for (const resolve of window.__requests.splice(0)) resolve(new Response(JSON.stringify(response)));
        }""", response)

    def answer(self, *answers):
        self.respond({"candidates": [{"content": {"parts": [{"text": json.dumps({"answers": answers})}]}}]})

    def rename(self, company):
        self.page.click("#editJobMetaBtn")
        self.page.fill("#editJobCompanyInput", company)
        self.page.click("#saveJobMetaBtn")


def test_failed_draft_save_recovers(app):
    """The next edit saves normally, and the job can still be removed."""
    app.open()
    app.questions()
    page = app.page
    app.fail_next_save("questions:job:a")
    page.fill(DRAFT, "W")
    expect(page.locator(NOTICE)).to_contain_text("Could not save")
    page.fill(DRAFT, "Why this role?")
    expect(page.locator(NOTICE)).to_have_text("Draft saved in this browser.")
    assert page.evaluate(READ, "questions:job:a")["input"] == "Why this role?"
    app.open()
    app.questions()
    expect(page.locator(DRAFT).first).to_have_value("Why this role?")
    page.click(".job-item-remove")
    expect(page.locator(".job-item")).to_have_count(0)


def test_queued_edits_survive_failed_save(app):
    """Edits made while the failing save is in flight are saved without another edit."""
    app.open()
    app.questions()
    page = app.page
    app.fail_next_save("questions:job:a")
    page.evaluate("""selector => {
      const field = document.querySelector(selector);
      for (const text of ['one', 'two', 'three']) {
        field.value = text;
        field.dispatchEvent(new Event('input', {bubbles: true}));
      }
    }""", DRAFT)
    expect(page.locator(NOTICE)).to_have_text("Draft saved in this browser.")
    assert page.evaluate("window.__failed") is True
    assert page.evaluate(READ, "questions:job:a")["input"] == "three"


def test_unsaved_draft_survives_reload(app):
    """A reload never discards text that storage has not accepted."""
    app.open()
    app.questions()
    page = app.page
    for text in ["first", "first and second"]:
        app.fail_next_save("questions:job:a")
        page.fill(DRAFT, text)
        page.wait_for_function("window.__failure === null")
    expect(page.locator(NOTICE)).to_contain_text("save this draft")
    assert page.evaluate(READ, "questions:job:a") is None
    app.open()
    app.questions()
    expect(page.locator(DRAFT).first).to_have_value("first and second")
    expect(page.locator("#questionsPanel > section")).to_have_count(0)


def test_failed_draft_moves_to_first_job(app):
    """Adding the first job keeps a draft whose last save failed."""
    app.open()
    app.questions()
    page = app.page
    app.fail_next_save("questions:standalone")
    page.fill(DRAFT, "Standalone question")
    expect(page.locator(NOTICE)).to_contain_text("Could not save")
    page.fill("#jobDescriptionInput", "Company: Acme\nRole: Analyst")
    page.click("#addJobBtn")
    expect(page.locator(".job-item")).to_have_count(1)
    app.open()
    expect(page.locator(DRAFT).first).to_have_value("Standalone question")
    expect(page.locator("#questionsPanel > section")).to_have_count(0)


test_failed_draft_moves_to_first_job.options = {"jobs": False}


def test_rename_survives_generation(app):
    """A finished run keeps the new name, and typing in the form is not reset."""
    app.open()
    page = app.page
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    app.rename("Renamed Co")
    expect(page.locator("#selectedJobTitle")).to_have_text("Renamed Co - Counsel")
    page.click("#editJobMetaBtn")
    page.fill("#editJobRoleInput", "Half typed")
    app.respond(suite.RESPONSE)
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    expect(page.locator("#editJobRoleInput")).to_have_value("Half typed")
    page.click("#cancelJobMetaBtn")
    expect(page.locator("#selectedJobTitle")).to_have_text("Renamed Co - Counsel")
    job = page.evaluate(READ, "session:state")["jobs"][0]
    assert (job["company"], job["role"], job["status"]) == ("Renamed Co", "Counsel", "done"), job
    assert job["recommendation"] == "Synthetic generation"
    page.click("#editJobMetaBtn")
    expect(page.locator("#editJobRoleInput")).to_have_value("Counsel")


def test_rename_while_loading_keeps_bank(app):
    """Nothing is saved until restore finishes, and the typed name is kept."""
    page = app.page
    app.held = []
    page.goto(app.url, wait_until="domcontentloaded")
    # Jobs are restored before the engine is requested to read the stored documents.
    for _ in range(160):
        if app.held:
            break
        page.wait_for_timeout(50)
    assert app.held, "the engine was never requested"
    page.click("#previewCoverLetterBtn")
    page.locator(".job-item").wait_for()
    app.rename("Early rename")
    expect(page.locator("#toastHost")).to_contain_text("finished loading")
    held, app.held = app.held, None
    for route in held:
        route.continue_()
    app.wait_ready()
    expect(page.locator("#editJobCompanyInput")).to_have_value("Early rename")
    page.click("#saveJobMetaBtn")
    expect(page.locator("#selectedJobTitle")).to_have_text("Early rename - Counsel")
    app.open()
    expect(page.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    expect(page.locator("#selectedJobTitle")).to_have_text("Early rename - Counsel")


test_rename_while_loading_keeps_bank.options = {"samples": True}


def test_redo_all_is_labelled(app):
    """The button says Redo All when a run would replace finished work."""
    app.open()
    page = app.page
    button = page.locator("#runAllBtn")
    page.click("#runMenuBtn")
    expect(button).to_have_text("Redo All")
    expect(button).to_have_attribute("title", "Regenerates every application and replaces any edits you made")
    button.click()
    page.wait_for_function("window.__requests.length === 4")
    expect(button).to_have_text("Redo All")
    app.respond(suite.RESPONSE)
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    assert [job["status"] for job in page.evaluate(READ, "session:state")["jobs"]] == ["done", "done"]
    page.fill("#jobDescriptionInput", "Company: Acme")
    page.click("#addJobBtn")
    expect(page.locator(".job-item")).to_have_count(3)
    expect(button).to_have_text("Generate All")


test_redo_all_is_labelled.options = {"second": "failed"}


def test_engine_failure_keeps_documents(app):
    """Stored files stay listed, and uploads work once the engine can load."""
    app.engine_down = True
    app.open()
    page = app.page
    expect(page.locator("#baseFileMeta")).to_contain_text("base.docx (couldn’t be read")
    expect(page.locator("#resumeFileMeta")).to_contain_text("resume.docx (couldn’t be read")
    expect(page.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    app.rename("Saved while down")
    expect(page.locator("#selectedJobTitle")).to_contain_text("Saved while down")
    app.engine_down = False
    page.set_input_files("#resumeFileInput", suite.ROOT / "tests/fixtures/wordcraft-export-b.docx")
    expect(page.locator("#resumeFileMeta")).to_have_text("Resume: wordcraft-export-b.docx")
    app.open()
    expect(page.locator("#baseFileMeta")).to_have_text("Base: base.docx")
    expect(page.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    assert page.evaluate(READ, "session:state")["sampleDocuments"][0]["fileName"] == "old.docx"


test_engine_failure_keeps_documents.options = {"legacy": True}


def test_saving_answer_keeps_other_draft(app):
    """Saving to the bank keeps a pending draft. Removing a saved answer rejects it."""
    app.open()
    app.questions()
    page = app.page
    submit = page.locator(".questions-form [type=submit]")
    answers = page.locator(".question-results textarea")
    save = page.locator(".answer-save-button")
    app.select("Second")
    page.locator(DRAFT).first.fill("Leadership?")
    submit.click()
    app.answer("I led a team of six.")
    expect(answers).to_have_count(1)

    app.select("Example")
    page.locator(DRAFT).first.fill("Office skills?")
    submit.click()
    page.wait_for_function("window.__requests.length === 1")
    app.select("Second")
    save.click()
    expect(save).to_have_text("✓ Saved")
    # An edited answer to the same question is added beside the first one.
    answers.fill("I led a team of eight.")
    save.click()
    expect(page.locator("#savedAnswersPanel summary")).to_have_text("Saved answers (2)")
    app.answer("I use Excel daily.")
    app.select("Example")
    expect(answers).to_have_value("I use Excel daily.")
    saved = page.evaluate(READ, "samples:saved-answers")
    assert [item["answer"] for item in saved] == ["I led a team of six.", "I led a team of eight."]
    assert len({item["id"] for item in saved}) == 2

    submit.click()
    page.wait_for_function("window.__requests.length === 1")
    page.click("#savedAnswersPanel summary")
    page.get_by_role("button", name="Remove saved answer").first.click()
    expect(page.locator("#savedAnswersPanel summary")).to_have_text("Saved answers (1)")
    app.answer("Based on a removed answer.")
    expect(page.locator(".questions-form [role=status]").first).to_contain_text("changed")
    expect(answers).to_have_value("I use Excel daily.")


test_saving_answer_keeps_other_draft.options = {"second": "done"}


def test_corrected_answer_is_sent(app):
    """Both versions stay listed, and Gemini gets only the correction with its question."""
    app.open()
    app.questions()
    page = app.page
    page.evaluate("""() => {
      window.__bodies = [];
      window.__persist = 0;
      navigator.storage.persist = async () => { window.__persist += 1; return true; };
      const send = window.fetch;
      window.fetch = (url, options) => {
        if (options?.body) window.__bodies.push(options.body);
        return send(url, options);
      };
    }""")
    original = ("I inherited a slow monthly backlog, interviewed five colleagues and built a shared intake form. "
                "The team cut processing delays by twenty percent that quarter and kept the process afterwards.")
    corrected = original.replace("twenty", "twelve")
    field = page.locator(".question-results textarea")
    save = page.locator(".answer-save-button")
    page.fill(DRAFT, "Describe an improvement.")
    page.click(".questions-form [type=submit]")
    app.answer(original)
    expect(field).to_have_value(original)
    save.click()
    expect(save).to_have_text("✓ Saved")
    field.fill(corrected)
    save.click()
    expect(page.locator("#savedAnswersPanel summary")).to_have_text("Saved answers (2)")
    page.fill(DRAFT, "Describe process work.")
    page.click(".questions-form [type=submit]")
    page.wait_for_function("window.__requests.length === 1")
    body = json.loads(page.evaluate("window.__bodies.at(-1)"))
    sources = json.loads(body["contents"][0]["parts"][0]["text"])
    assert sources["savedAnswers"] == [{"question": "Describe an improvement.", "answer": corrected}]
    assert page.evaluate("window.__persist") == 1
    app.answer("Done.")


def save_to_bank(app, question, text):
    app.page.fill(DRAFT, question)
    app.page.click(".questions-form [type=submit]")
    app.answer(text)
    expect(app.page.locator(".question-results textarea")).to_have_value(text)
    app.page.click(".answer-save-button")
    expect(app.page.locator(".answer-save-button")).to_have_text("✓ Saved")


def test_saved_answer_edits(app):
    """An unedited AI draft is flagged, and the bank entry can be corrected in place."""
    app.open()
    app.questions()
    page = app.page
    save_to_bank(app, "Leadership?", "I led a team of nine.")
    expect(page.locator(".answer-save-status")).to_contain_text("Check the facts")
    page.click("#savedAnswersPanel summary")
    row = page.locator("#savedAnswersPanel li")
    expect(row).to_contain_text("Saved as Gemini wrote it")
    row.get_by_role("button", name="Edit").click()
    field = row.locator("textarea")
    expect(field).to_be_focused()
    save = row.get_by_role("button", name="Save changes")
    field.fill("I led [number] people.")
    expect(save).to_be_disabled()
    field.fill("I led a team of six.")
    # Adding a file redraws the panel. The edit must stay.
    page.set_input_files("#sampleFilesInput", {"name": "x.txt", "mimeType": "text/plain", "buffer": b"Notes."})
    expect(page.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    expect(field).to_have_value("I led a team of six.")
    app.fail_next_save("samples:saved-answers")
    save.click()
    expect(page.locator("#toastHost")).to_contain_text("Could not save your changes")
    expect(field).to_have_value("I led a team of six.")
    save.click()
    expect(row.locator("p").first).to_have_text("I led a team of six.")
    expect(row).not_to_contain_text("Saved as Gemini wrote it")
    app.open()
    page.click("#savedAnswersPanel summary")
    expect(row).to_have_count(1)
    expect(row).to_contain_text("I led a team of six.")
    # Saving without changes closes the editor.
    row.get_by_role("button", name="Edit").click()
    save.click()
    expect(field).to_have_count(0)


def test_checked_answer_and_older_versions(app):
    """Marking as checked clears the flag, and the replaced version is labelled."""
    app.open()
    app.questions()
    page = app.page
    original = "I rebuilt the intake process with five colleagues and cut the waiting time for new clients by twenty percent."
    save_to_bank(app, "Improvement?", original)
    page.click("#savedAnswersPanel summary")
    rows = page.locator("#savedAnswersPanel li")
    # Opening and saving without an edit does not confirm the facts.
    rows.get_by_role("button", name="Edit").click()
    rows.get_by_role("button", name="Save changes").click()
    expect(rows).to_contain_text("Saved as Gemini wrote it")
    rows.get_by_role("button", name="Mark").click()
    expect(rows).not_to_contain_text("Saved as Gemini wrote it")
    field = page.locator(".question-results textarea")
    save = page.locator(".answer-save-button")
    field.fill(original.replace("twenty", "twelve"))
    save.click()
    expect(rows).to_have_count(2)
    expect(rows.first).to_contain_text("Older version")
    expect(rows.last).not_to_contain_text("Older version")
    field.fill(original)
    expect(save).to_have_text("Save to Experience Bank")
    save.click()
    expect(save).to_have_text("✓ Saved")
    expect(rows).to_have_count(2)
    expect(rows.last).to_contain_text("Older version")


def test_bank_uploads_explain_skips(app):
    """Repeats are skipped, old encodings are read, PDFs are read, and failures are named."""
    library = """export const GlobalWorkerOptions = {};
      export const getDocument = ({data}) => ({
        destroy: async () => {},
        promise: Promise.resolve({numPages: 1, getPage: async () => ({getTextContent: async () => ({
          items: data.length > 8 ? [{str: 'Coached interns.', hasEOL: true, height: 10, transform: [1,0,0,1,0,9]}] : []
        })})})
      });"""
    loads = []

    def serve(route):
        loads.append(route.request.url)
        # The first load fails, as if offline.
        if len(loads) == 1:
            return route.abort()
        route.fulfill(body=library, content_type="text/javascript", headers={"Access-Control-Allow-Origin": "*"})

    app.context.route("**/pdf.min.mjs", serve)
    app.open()
    page = app.page
    banner = page.locator("#statusBanner")
    meta = page.locator("#samplesFileMeta")

    def add(*files):
        page.set_input_files("#sampleFilesInput", [
            {"name": name, "mimeType": "application/octet-stream", "buffer": body} for name, body in files])

    add(("notes.txt", b"I\x92ve led teams."), ("copy.txt", b"I\x92ve led teams."), ("photo.png", b"x"))
    expect(banner).to_contain_text("Added 1 file")
    expect(banner).to_contain_text("“copy.txt” (already in your bank), “photo.png” (it is not a DOCX, PDF, TXT or Markdown file)")
    assert not loads
    key = page.evaluate(READ, "session:state")["sampleDocuments"][0]["storageKey"]
    assert page.evaluate(READ, key + ":text") == "I’ve led teams."
    add(("notes.txt", b"I\x92ve led teams."))
    expect(banner).to_contain_text("Nothing was added")
    expect(meta).to_have_text("1 file uploaded.")
    add(("notes.txt", b"I\x92ve led crews."))
    expect(meta).to_have_text("2 files uploaded.")
    add(("review.pdf", b"%PDF-long-enough"))
    expect(banner).to_contain_text("“review.pdf” (the PDF reader could not load, so check your connection or update your browser)")
    # The next file loads the reader again.
    add(("scan.pdf", b"%PDF"), ("review.pdf", b"%PDF-long-enough"))
    expect(banner).to_contain_text("Added 1 file")
    expect(banner).to_contain_text("“scan.pdf” (it has no readable text and may be a scan)")
    expect(meta).to_have_text("3 files uploaded.")


def test_bank_messages_are_readable(app):
    """Skip reasons fit on a phone, a stale tab gets useful advice, and leaving warns about edits."""
    app.open()
    app.questions()
    page = app.page
    page.set_viewport_size({"width": 375, "height": 800})
    toast = page.locator("#toastHost")
    page.set_input_files("#sampleFilesInput", [
        {"name": f"my-resume-from-{year}-final.docx", "mimeType": "", "buffer": b"not a zip"} for year in (2023, 2024)])
    expect(toast).to_contain_text("2024-final.docx” (the Word file could not be opened)")
    box = toast.evaluate("""el => { const r = el.getBoundingClientRect();
      return {clipped: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1, left: r.left, right: r.right}; }""")
    assert not box["clipped"] and box["left"] >= 0 and box["right"] <= 375, box
    page.wait_for_timeout(5600)
    expect(toast).to_have_class("toast-host visible")
    page.set_viewport_size({"width": 1500, "height": 960})

    save_to_bank(app, "Leadership?", "I led a team of nine.")
    page.click("#savedAnswersPanel summary")
    row = page.locator("#savedAnswersPanel li")
    row.get_by_role("button", name="Edit").click()
    page.reload()
    app.wait_ready()
    assert not app.dialogs
    page.click("#savedAnswersPanel summary")
    row.get_by_role("button", name="Edit").click()
    row.locator("textarea").fill("I led a team of six.")
    page.reload()
    app.wait_ready()
    assert len(app.dialogs) == 1

    other = app.context.new_page()
    other.goto(app.url)
    expect(other.locator("#importSamplesBtn")).to_be_enabled()
    other.set_input_files("#sampleFilesInput", {"name": "other.txt", "mimeType": "text/plain", "buffer": b"Other."})
    expect(other.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    page.set_input_files("#sampleFilesInput", {"name": "mine.txt", "mimeType": "text/plain", "buffer": b"Mine."})
    expect(toast).to_have_text("This change was not saved, because another tab made changes. Reload this page, then try again.")


def test_clear_all_names_the_bank(app):
    """The warning says what the bank holds and how to keep it."""
    app.open()
    app.page.evaluate("document.querySelector('#clearAllDataBtn').click()")
    expect(app.page.locator("#samplesFileMeta")).to_have_text("No files uploaded.")
    assert "Experience Bank: 1 file and 0 saved answers" in app.dialogs[0]
    assert "Export backup" in app.dialogs[0]


test_clear_all_names_the_bank.options = {"samples": True}


def test_bank_files_keep_pending_draft(app):
    """Adding a file keeps a pending draft, even mid-upload. Removing a used file rejects it."""
    app.open()
    app.questions()
    page = app.page
    submit = page.locator(".questions-form [type=submit]")
    status = page.locator(".questions-form [role=status]").first
    answers = page.locator(".question-results textarea")
    page.fill(DRAFT, "Training?")
    submit.click()
    page.wait_for_function("window.__requests.length === 1")
    page.evaluate("""() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function() {
        if (this.name !== 'late.txt') return read.call(this);
        return new Promise(resolve => { window.__release = () => resolve(read.call(this)); });
      };
    }""")
    page.set_input_files("#sampleFilesInput", {"name": "late.txt", "mimeType": "text/plain", "buffer": b"Wrote guides."})
    page.wait_for_function("() => Boolean(window.__release)")
    app.answer("I trained six people.")
    page.wait_for_timeout(300)
    expect(status).to_have_text("Drafting answers…")
    page.evaluate("window.__release()")
    expect(answers).to_have_value("I trained six people.")
    expect(page.locator("#samplesFileMeta")).to_have_text("2 files uploaded.")
    expect(submit).to_be_enabled()

    submit.click()
    page.wait_for_function("window.__requests.length === 1")
    page.click("#bankFiles summary")
    page.get_by_role("button", name="Remove bank.txt").click()
    expect(page.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    app.answer("Based on a removed file.")
    expect(status).to_contain_text("changed")
    expect(answers).to_have_value("I trained six people.")
    expect(submit).to_be_enabled()


test_bank_files_keep_pending_draft.options = {"samples": True}


def test_answers_shown_when_storage_fails(app):
    """Drafted answers appear and survive a reload even when storage rejects them."""
    app.open()
    app.questions()
    page = app.page
    answers = page.locator(".question-results textarea")
    page.fill(DRAFT, "Why?")
    expect(page.locator(NOTICE)).to_have_text("Draft saved in this browser.")
    page.evaluate("""() => Object.defineProperty(window, '__failure', {
      configurable: true, get: () => ({key: 'questions:job:a', operation: 'put'}), set() {}
    })""")
    page.click(".questions-form [type=submit]")
    app.answer("A paid answer.")
    expect(answers).to_have_value("A paid answer.")
    expect(page.locator(NOTICE)).to_contain_text("Could not save this draft")
    expect(page.locator(".questions-form [type=submit]")).to_be_enabled()
    assert not page.evaluate(READ, "questions:job:a").get("items")
    app.open()
    expect(answers).to_have_value("A paid answer.")
    expect(page.locator("#questionsPanel > section")).to_have_count(0)
    assert page.evaluate(READ, "questions:job:a")["items"][0]["answer"] == "A paid answer."


def test_retry_during_run_explains(app):
    """Retry during a run says why it cannot start and leaves the selection alone."""
    app.open()
    page = app.page
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    page.click(".job-item-retry")
    expect(page.locator("#toastHost")).to_have_text("Wait for generation to finish, then retry.")
    expect(page.locator("#statusBanner")).to_be_visible()
    expect(page.locator("#selectedJobTitle")).to_contain_text("Example")
    app.respond(suite.RESPONSE)
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    page.click(".job-item-retry")
    page.wait_for_function("window.__requests.length === 2")
    expect(page.locator("#selectedJobTitle")).to_contain_text("Second")


test_retry_during_run_explains.options = {"second": "failed"}


def test_lone_bracket_can_be_saved(app):
    """Only a highlighted prompt blocks saving."""
    app.open()
    app.questions()
    page = app.page
    page.fill(DRAFT, "Range?")
    page.click(".questions-form [type=submit]")
    app.answer("[Which range?]")
    save = page.locator(".answer-save-button")
    field = page.locator(".question-results textarea")
    expect(save).to_be_disabled()
    expect(page.locator(".answer-jump")).to_be_visible()
    field.fill("Scores in the range 0] to 10")
    expect(page.locator(".answer-jump")).to_be_hidden()
    save.click()
    expect(save).to_have_text("✓ Saved")


def test_question_steps_keep_letter_checklist(app):
    """Finishing the question steps leaves the cover letter checklist available."""
    app.open()
    page = app.page
    app.questions()
    page.set_input_files("#sampleFilesInput", {"name": "bank.txt", "mimeType": "text/plain", "buffer": b"Trained six."})
    expect(page.locator("#samplesFileMeta")).to_have_text("1 file uploaded.")
    page.fill(DRAFT, "Why?")
    page.click(".questions-form [type=submit]")
    app.answer("Because I trained six people.")
    expect(page.locator("#onboardingHint")).to_contain_text("4/4")
    expect(page.locator("#onboardingModal")).to_be_hidden()
    page.click("#previewCoverLetterBtn")
    expect(page.locator("#onboardingModal")).to_be_visible()
    expect(page.locator("#onboardingHint")).to_contain_text("1/4")


test_question_steps_keep_letter_checklist.options = {"jobs": False, "bare": True}


def test_add_and_remove_together(app):
    """Adding and removing at the same moment keeps both changes, in either order."""
    app.open()
    page = app.page
    for removed, order in [("Second", ["remove", "add"]), ("Example", ["add", "remove"])]:
        page.fill("#jobDescriptionInput", f"Company: After {removed}")
        page.evaluate("""([removed, order]) => {
          const card = [...document.querySelectorAll('.job-item')].find(item => item.textContent.includes(removed));
          const buttons = {add: document.querySelector('#addJobBtn'), remove: card.querySelector('.job-item-remove')};
          for (const action of order) buttons[action].click();
        }""", [removed, order])
        expect(page.locator(".job-item-main", has_text=f"After {removed}")).to_have_count(1)
        expect(page.locator(".job-item-title", has_text=removed).filter(has_not_text="After")).to_have_count(0)
    names = [job["company"] for job in page.evaluate(READ, "session:state")["jobs"]]
    assert names == ["After Second", "After Example"], names


test_add_and_remove_together.options = {"second": "done"}


def main():
    tests = [value for name, value in globals().items() if name.startswith("test_")]
    entries = [entry for entry in ENTRIES if entry in sys.argv] or ENTRIES
    chosen = [name for name in sys.argv[1:] if name not in ENTRIES]
    failures = 0
    server = suite.Server(("127.0.0.1", 0), partial(suite.Handler, directory=suite.ROOT))
    Thread(target=server.serve_forever, daemon=True).start()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome")
        for entry in entries:
            for test in tests:
                if chosen and test.__name__ not in chosen:
                    continue
                app = App(browser, f"http://127.0.0.1:{server.server_port}", entry, **getattr(test, "options", {}))
                try:
                    test(app)
                    errors = app.page.evaluate("window.__errors")
                    assert not errors, errors
                    print("PASS", entry, test.__name__, flush=True)
                except Exception as error:
                    failures += 1
                    # Failure text can include page emoji that a Windows console cannot print.
                    detail = ascii(" ".join((str(error) or repr(error)).split())[:300])
                    line = traceback.extract_tb(error.__traceback__)[1].lineno
                    print("FAIL", entry, test.__name__, f"line {line}:", detail, flush=True)
                finally:
                    app.context.close()
        browser.close()
    server.shutdown()
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
