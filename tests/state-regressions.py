"""Run with python tests/state-regressions.py. Requires Playwright and Chrome.

Covers the findings in the frontend state audits: startup, stalled files, draft recovery,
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
        self.accept = True
        self.page.on("dialog", self.on_dialog)
        self.page.goto(origin + "/seed")
        self.page.evaluate(suite.SEED)
        self.page.evaluate(SETUP, {"jobs": jobs, **setup})

    def on_dialog(self, dialog):
        self.dialogs.append(dialog.message)
        dialog.accept() if self.accept else dialog.dismiss()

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


def test_long_file_name_is_cut_off(app):
    """A long file name is cut off in its chip, with the full name on hover."""
    app.open()
    page = app.page
    width = page.locator("#sidebar").evaluate("el => el.getBoundingClientRect().width")
    name = "Gwen Stacy - Cover Letter - Alchemax (RA Quant Research Associate, Summer Programme 2027).docx"
    data = (suite.ROOT / "tests/fixtures/wordcraft-export-b.docx").read_bytes()
    page.set_input_files("#resumeFileInput", {"name": name, "mimeType": "application/octet-stream", "buffer": data})
    chip = page.locator("#resumeFileMeta")
    expect(chip).to_have_text(f"Resume: {name}")
    expect(chip).to_have_attribute("title", f"Resume: {name}")
    sizes = page.evaluate("""() => {
      const sidebar = document.querySelector('#sidebar');
      const card = document.querySelector('#sourcePanel');
      const label = document.querySelector('#resumeFileMeta .meta-line-text');
      return {sidebar: sidebar.getBoundingClientRect().width, scroll: sidebar.scrollWidth,
        client: sidebar.clientWidth, card: card.getBoundingClientRect().right,
        edge: sidebar.getBoundingClientRect().right, cut: label.scrollWidth > label.clientWidth};
    }""")
    assert sizes["sidebar"] == width, sizes
    assert sizes["scroll"] <= sizes["client"], sizes
    assert sizes["card"] <= sizes["edge"], sizes
    assert sizes["cut"], sizes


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


FULL_STORAGE = """const put = IDBObjectStore.prototype.put;
IDBObjectStore.prototype.put = function(...args) {
  if (sessionStorage.full) throw new DOMException('Full', 'QuotaExceededError');
  return put.apply(this, args);
};"""
TAILORED = {"candidates": [{"content": {"parts": [{"text": json.dumps({"recommendation": "ok", "operations": []})}]}}]}


def test_full_storage_does_not_block_loading(app):
    """Text that storage refuses opens as an unsaved draft, and is saved once there is room."""
    app.context.add_init_script(FULL_STORAGE)
    app.open()
    app.questions()
    page = app.page
    page.evaluate("sessionStorage.full = '1'")
    page.fill(DRAFT, "Only copy")
    expect(page.locator(NOTICE)).to_contain_text("Could not save")
    for _ in range(2):
        app.open()
        expect(page.locator(".job-item")).to_have_count(1)
        expect(page.locator(DRAFT).first).to_have_value("Only copy")
        expect(page.locator(NOTICE)).to_contain_text("Could not save")
    page.evaluate("sessionStorage.removeItem('full')")
    page.fill(DRAFT, "Only copy, edited")
    expect(page.locator(NOTICE)).to_have_text("Draft saved in this browser.")
    app.open()
    expect(page.locator(DRAFT).first).to_have_value("Only copy, edited")
    expect(page.locator(NOTICE)).to_have_text("Draft saved in this browser.")


def test_clear_all_works_after_failed_startup(app):
    """Data that cannot be loaded can still be cleared, and other actions explain the problem."""
    app.page.evaluate("""async () => {
      const {createDocumentStore} = await import('/document-store.js');
      const store = await createDocumentStore();
      await store.putJson('session:state', {jobs: [], sampleDocuments: [null]});
      store.close();
    }""")
    page = app.page
    page.goto(app.url)
    expect(page.locator("#toastHost")).to_contain_text("load saved applications")
    page.set_input_files("#sampleFilesInput", {"name": "a.txt", "mimeType": "text/plain", "buffer": b"Some text"})
    expect(page.locator("#toastHost")).to_contain_text("Reload this page")
    page.click("#settingsBtn")
    page.click("#clearAllDataBtn")
    app.wait_ready()
    assert "deletes your Experience Bank" in app.dialogs[0]
    expect(page.locator(".job-item")).to_have_count(0)
    page.set_input_files("#sampleFilesInput", {"name": "a.txt", "mimeType": "text/plain", "buffer": b"Some text"})
    expect(page.locator("#bankFiles")).to_contain_text("a.txt")


def test_stalled_outside_files_do_not_block_startup(app):
    """The page starts even if every file from another site never answers."""
    app.context.route(lambda url: not url.startswith("http://127.0.0.1"), lambda route: None)
    app.page.goto(app.url, wait_until="commit")
    app.wait_ready()
    app.page.click("#settingsBtn")
    expect(app.page.locator("#settingsModal")).to_be_visible()
    expect(app.page.locator(".support-link")).to_have_attribute("href", "https://buymeacoffee.com/ansonlai")


def test_stalled_pdf_reader_unlocks(app):
    """A PDF reader that never loads is given up on, and the app can be used again."""
    app.context.route("**/pdf.min.mjs", lambda route: None)
    page = app.page
    page.clock.install()
    app.open()
    page.set_input_files("#sampleFilesInput", {"name": "a.pdf", "mimeType": "application/pdf", "buffer": b"%PDF-1.4"})
    expect(page.locator("#runSelectedBtn")).to_be_disabled()
    page.clock.fast_forward(31000)
    expect(page.locator("#toastHost")).to_contain_text("PDF reader could not load")
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    app.questions()


def test_stalled_preview_does_not_lock(app):
    """Uploads and generation finish without waiting for the preview library."""
    app.context.add_init_script("delete window.docx")
    app.context.route(lambda url: url.endswith("+esm"), lambda route: None)
    page = app.page
    page.goto(app.url, wait_until="commit")
    app.wait_ready()
    page.set_input_files("#baseFileInput", str(suite.ROOT / "tests/fixtures/wordcraft-export-b.docx"))
    expect(page.locator("#baseFileMeta")).to_contain_text("wordcraft-export-b.docx")
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    app.respond(TAILORED)
    expect(page.locator("#toastHost")).to_contain_text("Done")
    expect(page.locator("#runSelectedBtn")).to_be_enabled()


def second_tab(app):
    other = app.context.new_page()
    other.goto(app.url)
    other.wait_for_function("""() => document.querySelector('#modelSelect').options.length > 0
      && !document.querySelector('#previewQuestionsBtn').disabled""")
    other.click("#previewQuestionsBtn")
    return other


def test_draft_for_removed_job_is_not_reported_saved(app):
    """Text typed for a job removed in another tab is kept, and offered after a reload."""
    app.open()
    other = second_tab(app)
    app.page.click(".job-item-remove")
    expect(app.page.locator(".job-item")).to_have_count(0)
    for text in ["T", "Typed here"]:
        other.locator(DRAFT).first.fill(text)
    expect(other.locator(NOTICE)).to_contain_text("This job was removed in another tab")
    assert other.evaluate(READ, "questions:job:a") is None
    other.reload()
    other.locator("#previewQuestionsBtn:enabled").click()
    expect(other.locator("#questionsPanel > section textarea")).to_have_value("Typed here")


def test_clear_all_is_final_for_other_tabs(app):
    """A tab that was open during Clear All Data cannot write drafts back."""
    app.open()
    other = second_tab(app)
    app.page.click("#settingsBtn")
    app.page.click("#clearAllDataBtn")
    expect(app.page.locator("#baseFileMeta")).to_contain_text("No base")
    other.locator(DRAFT).first.fill("After clear")
    expect(other.locator(NOTICE)).to_contain_text("This job was removed in another tab")
    assert app.page.evaluate(READ, "questions:job:a") is None


def test_standalone_draft_is_not_hidden_by_new_job(app):
    """A draft without a job is not stored once another tab has added a job."""
    app.open()
    other = second_tab(app)
    app.page.fill("#jobDescriptionInput", "Company: Acme\nRole: Analyst")
    app.page.click("#addJobBtn")
    expect(app.page.locator(".job-item")).to_have_count(1)
    other.locator(DRAFT).first.fill("No job yet")
    expect(other.locator(NOTICE)).to_contain_text("A job was added in another tab")
    assert other.evaluate(READ, "questions:standalone") is None
    other.reload()
    other.locator("#previewQuestionsBtn:enabled").click()
    expect(other.locator("#questionsPanel > section textarea")).to_have_value("No job yet")


test_standalone_draft_is_not_hidden_by_new_job.options = {"jobs": False}


def test_undo_accept_asks_before_deleting_edits(app):
    """Undo keeps later edits unless the user agrees, and does not ask when there are none."""
    saved_edits = """async save => {
      const {createDocumentStore} = await import('/document-store.js');
      const drafts = await import('/wordcraft-drafts.js');
      const store = await createDocumentStore();
      if (save) await drafts.saveDraft(store, 'a:result',
        await drafts.sourceFingerprint(store, 'a:result', await store.getBlob('a:result')), await store.getBlob('base:source'));
      const draft = await store.getDraft('wordcraft:draft:a:result');
      store.close();
      return Boolean(draft);
    }"""
    app.open()
    page = app.page
    page.click("#acceptAllChangesBtn")
    expect(page.locator("#toastHost")).to_contain_text("Accepted")
    page.click("#undoAcceptBtn")
    expect(page.locator("#toastHost")).to_contain_text("Restored")
    assert not app.dialogs
    page.click("#acceptAllChangesBtn")
    expect(page.locator("#toastHost")).to_contain_text("Accepted")
    assert page.evaluate(saved_edits, True)
    app.accept = False
    page.click("#undoAcceptBtn")
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    assert len(app.dialogs) == 1 and "edits you made after accepting" in app.dialogs[0]
    assert page.evaluate(saved_edits, False)
    expect(page.locator("#undoAcceptBtn")).to_be_visible()
    app.accept = True
    page.click("#undoAcceptBtn")
    expect(page.locator("#toastHost")).to_contain_text("Restored")
    assert not page.evaluate(saved_edits, False)


def test_generation_without_browser_storage(app):
    """A validated key works for the visit when the browser blocks all storage."""
    app.context.add_init_script("""
      for (const name of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(window, name, {get() { throw new DOMException('Denied', 'SecurityError'); }});
      }
      IDBFactory.prototype.open = () => { throw new DOMException('Denied', 'SecurityError'); };""")
    app.open()
    page = app.page
    page.click("#welcomeSkipBtn")
    page.set_input_files("#baseFileInput", str(suite.ROOT / "tests/fixtures/wordcraft-export-b.docx"))
    expect(page.locator("#baseFileMeta")).to_contain_text("wordcraft-export-b.docx")
    page.fill("#jobDescriptionInput", "Company: Acme\nRole: Analyst")
    page.click("#addJobBtn")
    expect(page.locator(".job-item")).to_have_count(1)
    page.click("#settingsBtn")
    page.fill("#apiKeyInput", "first-key-123456")
    page.click("#saveApiKeyBtn")
    expect(page.locator("#toastHost")).to_contain_text("blocked saving this key")
    app.respond({"models": []})
    expect(page.locator("#apiKeyValidationChip")).to_contain_text("✓")
    page.fill("#apiKeyInput", "other-key-123456")
    expect(page.locator("#apiKeyValidationChip")).to_have_text("Not validated")
    page.fill("#apiKeyInput", "first-key-123456")
    page.click("#settingsCloseBtn")
    page.click("#runSelectedBtn")
    app.respond(TAILORED)
    expect(page.locator(".job-item-status")).to_have_text("Completed")


SUBMIT = ".questions-form [type=submit]"
ANSWERS = [{"id": "x", "question": "Q1", "answer": "First answer", "savedAt": 1},
           {"id": "y", "question": "Q2", "answer": "Second answer", "savedAt": 2, "unreviewed": True}]


def open_bank(app):
    app.page.evaluate("""async answers => {
      const {createDocumentStore} = await import('/document-store.js');
      const store = await createDocumentStore();
      await store.putJson('samples:saved-answers', answers);
      store.close();
    }""", ANSWERS)
    app.open()
    app.page.click("#savedAnswersPanel summary")
    return app.page.locator("#savedAnswersPanel li")


def test_answers_wait_for_the_same_job(app):
    """A job is tailored or answered, not both at once. Other jobs are unaffected."""
    app.open()
    page = app.page
    app.select("Example")
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    app.questions()
    page.fill(DRAFT, "Why?")
    page.click(SUBMIT)
    expect(page.locator(".questions-form")).to_contain_text("This job is being tailored")
    app.respond(TAILORED)
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    page.click(SUBMIT)
    page.wait_for_function("window.__requests.length === 1")
    page.click("#previewCoverLetterBtn")
    page.click("#runSelectedBtn")
    expect(page.locator("#toastHost")).to_contain_text("Answers for Example")
    app.select("Second")
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 3")
    page.evaluate("response => window.__requests.shift()(new Response(JSON.stringify(response)))",
                  {"candidates": [{"content": {"parts": [{"text": json.dumps({"answers": ["Because."]})}]}}]})
    app.select("Example")
    app.questions()
    expect(page.locator(".question-results textarea")).to_have_value("Because.")
    app.respond(TAILORED)
    expect(page.locator("#runSelectedBtn")).to_be_enabled()


test_answers_wait_for_the_same_job.options = {"second": "done"}


def test_own_saves_are_not_blamed_on_another_tab(app):
    """Renaming a job while documents are being read does not stop an export or a run."""
    app.context.add_init_script("""
      window.JSZip = class { file() {} async generateAsync() { return new Blob(['zip']); } };
      const digest = SubtleCrypto.prototype.digest;
      SubtleCrypto.prototype.digest = async function(...args) {
        await new Promise(resolve => setTimeout(resolve, 300));
        return digest.apply(this, args);
      };""")
    app.open()
    page = app.page
    for button, name in [("#downloadBtn", "First"), ("#runSelectedBtn", "Other")]:
        page.click("#editJobMetaBtn")
        page.fill("#editJobCompanyInput", name)
        page.click(button)
        page.wait_for_timeout(100)
        page.click("#saveJobMetaBtn")
        if button == "#downloadBtn":
            expect(page.locator("#toastHost")).to_contain_text("Exported")
        else:
            page.wait_for_function("window.__requests.length === 2")
            app.respond(TAILORED)
            expect(page.locator("#toastHost")).to_contain_text("Done")
        expect(page.locator("#selectedJobTitle")).to_contain_text(name)


def test_leaving_warns_about_work_in_progress(app):
    """Leaving asks first during a run, during an answer request and with an unsaved draft."""
    app.open()
    page = app.page
    asked = []
    page.on("dialog", lambda dialog: asked.append(dialog.type))
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    app.open()
    assert asked == ["beforeunload"], asked
    app.questions()
    page.fill(DRAFT, "Why?")
    expect(page.locator(NOTICE)).to_have_text("Draft saved in this browser.")
    app.open()
    assert len(asked) == 1, asked
    page.click(SUBMIT)
    page.wait_for_function("window.__requests.length === 1")
    app.open()
    assert len(asked) == 2, asked
    app.fail_next_save("questions:job:a")
    page.fill(DRAFT, "Not stored")
    expect(page.locator(NOTICE)).to_contain_text("Could not save")
    app.open()
    assert len(asked) == 3, asked
    app.fail_next_save("questions:job:a")
    page.fill(DRAFT, "Not stored either")
    expect(page.locator(NOTICE)).to_contain_text("Could not save")
    page.click("#settingsBtn")
    page.click("#clearAllDataBtn")
    expect(page.locator(".job-item")).to_have_count(0)
    app.wait_ready()
    assert asked[3:] == ["confirm"], asked


def test_saved_answer_is_locked_while_saving(app):
    """Nothing can be typed or pressed in a row until its save finishes, even if the list is redrawn."""
    rows = open_bank(app)
    page = app.page
    rows.first.get_by_text("Edit", exact=True).click()
    rows.first.locator("textarea").fill("Edited once")
    locked = page.evaluate("""() => {
      const rows = document.querySelectorAll('#savedAnswersPanel li');
      rows[1].querySelectorAll('button')[1].click();
      rows[0].querySelector('button').click();
      return rows[0].querySelector('textarea').readOnly
        && [...rows[0].querySelectorAll('button')].every(button => button.disabled);
    }""")
    assert locked
    expect(rows.first.locator("p").first).to_have_text("Edited once")
    expect(rows.nth(1)).not_to_contain_text("Check the facts")
    assert [item["answer"] for item in page.evaluate(READ, "samples:saved-answers")] == ["Edited once", "Second answer"]
    rows.first.get_by_text("Edit", exact=True).click()
    rows.first.locator("textarea").fill("Edited twice")
    app.fail_next_save("session:state")
    rows.first.get_by_text("Save changes").click()
    expect(page.locator("#toastHost")).to_contain_text("Could not save your changes")
    rows.first.locator("textarea").fill("Edited twice, still here")
    rows.first.get_by_text("Save changes").click()
    expect(rows.first.locator("p").first).to_have_text("Edited twice, still here")


def test_failed_clear_keeps_open_edits(app):
    """Clear All Data forgets unsaved text only once everything is cleared."""
    rows = open_bank(app)
    page = app.page
    rows.first.get_by_text("Edit", exact=True).click()
    rows.first.locator("textarea").fill("Long unsaved edit")
    app.fail_next_save("session:state")
    page.click("#settingsBtn")
    page.click("#clearAllDataBtn")
    expect(page.locator("#toastHost")).to_contain_text("save this change")
    page.click("#settingsCloseBtn")
    rows.nth(1).get_by_text("Mark as checked").click()
    expect(page.locator("#toastHost")).to_contain_text("marked as checked")
    expect(rows.first.locator("textarea")).to_have_value("Long unsaved edit")


def test_rename_keeps_names_filled_in_by_a_run(app):
    """Saving the open name form changes only the fields the user edited."""
    app.open()
    page = app.page
    page.click("#editJobMetaBtn")
    page.fill("#editJobCompanyInput", "")
    page.fill("#editJobRoleInput", "")
    page.click("#saveJobMetaBtn")
    expect(page.locator("#jobMetaEditForm")).to_be_hidden()
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    page.click("#editJobMetaBtn")
    page.fill("#editJobRoleInput", "Senior Counsel")
    app.respond({"candidates": [{"content": {"parts": [{"text": json.dumps(
        {"recommendation": "ok", "operations": [], "inferredCompany": "Acme", "inferredRole": "Counsel"})}]}}]})
    expect(page.locator(".job-item-title")).to_have_text("Acme")
    expect(page.locator("#editJobCompanyInput")).to_have_value("Acme")
    expect(page.locator("#editJobRoleInput")).to_have_value("Senior Counsel")
    page.click("#saveJobMetaBtn")
    expect(page.locator("#selectedJobTitle")).to_have_text("Acme - Senior Counsel")
    page.click("#editJobMetaBtn")
    page.fill("#editJobCompanyInput", "")
    page.click("#saveJobMetaBtn")
    expect(page.locator("#selectedJobTitle")).to_have_text("Senior Counsel")


def test_tour_buttons_handle_enter(app):
    """Enter presses the focused tour button, and moves on when no button has focus."""
    app.open()
    page = app.page
    page.click("#settingsBtn")
    page.click("#onboardingBtn")
    step = page.locator(".tour-step-label")
    expect(step).to_contain_text("Step 1")
    page.keyboard.press("Enter")
    expect(step).to_contain_text("Step 2")
    page.locator("[data-tour-action=next]").press("Enter")
    expect(step).to_contain_text("Step 3")
    page.locator("[data-tour-action=back]").press("Enter")
    expect(step).to_contain_text("Step 2")
    page.locator("[data-tour-action=skip]").press("Enter")
    expect(page.locator(".tour-popover")).to_have_count(0)


def open_editor(app):
    """Start the real editor. Returns its status note and the button beside it."""
    page = app.page
    page.evaluate("localStorage.setItem('coverLetterAi.documentEditing', 'true')")
    page.goto(app.url)
    app.wait_ready()
    note = page.locator(".wordcraft-export-note span")
    expect(note).to_contain_text("save automatically", timeout=60000)
    return note, page.locator(".wordcraft-export-note button")


def type_in_editor(app, text):
    box = app.page.locator("#previewHost iframe").bounding_box()
    app.page.mouse.click(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    app.page.keyboard.type(text)


def test_editor_keeps_its_save_error(app):
    """In the real editor, a failed save stays visible after a blocked action, then clears once saved."""
    page = app.page
    note, retry = open_editor(app)
    page.evaluate("""() => {
      const put = IDBObjectStore.prototype.put;
      window.__full = true;
      IDBObjectStore.prototype.put = function(...args) {
        if (window.__full && String(args[1]).startsWith('wordcraft:draft')) throw new DOMException('Full', 'QuotaExceededError');
        return put.apply(this, args);
      };
      window.__notes = [];
      const note = document.querySelector('.wordcraft-export-note span');
      new MutationObserver(() => window.__notes.push(note.textContent)).observe(note, {childList: true, characterData: true, subtree: true});
    }""")
    type_in_editor(app, "Edited here ")
    expect(note).to_contain_text("Browser storage is full")
    page.evaluate("window.__notes.length = 0")
    page.click("#acceptAllChangesBtn")
    expect(page.locator("#toastHost")).to_contain_text("could not be saved")
    page.wait_for_timeout(300)
    expect(note).to_contain_text("Browser storage is full")
    expect(retry).to_be_visible()
    notes = page.evaluate("window.__notes")
    assert not any("save automatically" in text for text in notes), notes
    page.evaluate("window.__full = false")
    retry.click()
    expect(note).to_contain_text("Edits saved")
    expect(retry).to_be_hidden()
    page.click("#acceptAllChangesBtn")
    expect(page.locator("#toastHost")).to_contain_text("Accepted")
    expect(retry).to_be_hidden()


def test_progress_stays_visible_while_adding_a_job(app):
    """A message shown during a run does not replace the run's progress."""
    app.open()
    page = app.page
    page.click("#runSelectedBtn")
    page.wait_for_function("window.__requests.length === 2")
    strip = page.locator("#statusBanner.status-progress-strip")
    expect(strip).to_contain_text("Example")
    page.fill("#jobDescriptionInput", "Another posting")
    page.click("#addJobBtn")
    expect(page.locator(".job-item")).to_have_count(2)
    expect(page.locator("#toastHost")).to_contain_text("Added job")
    expect(strip).to_be_visible()
    expect(strip).to_contain_text("Example")
    app.respond(TAILORED)
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    expect(page.locator("#statusBanner")).to_be_hidden()


def test_typed_names_survive_selecting_another_job(app):
    """Each job keeps its own open name form until it is saved or cancelled."""
    app.open()
    page = app.page
    company = page.locator("#editJobCompanyInput")
    form = page.locator("#jobMetaEditForm")
    page.click("#editJobMetaBtn")
    company.fill("Typed for the first")
    app.select("Second")
    expect(form).to_be_hidden()
    page.click("#editJobMetaBtn")
    expect(company).to_have_value("Second")
    company.fill("Typed for the second")
    app.select("Example")
    expect(company).to_have_value("Typed for the first")
    page.click("#saveJobMetaBtn")
    expect(page.locator("#selectedJobTitle")).to_contain_text("Typed for the first")
    app.select("Second")
    expect(company).to_have_value("Typed for the second")
    page.click("#cancelJobMetaBtn")
    expect(form).to_be_hidden()
    page.click("#editJobMetaBtn")
    expect(company).to_have_value("Second")


test_typed_names_survive_selecting_another_job.options = {"second": "done"}


def test_first_job_waits_for_standalone_answers(app):
    """Adding the first job does not throw away answers that are still being drafted."""
    app.open()
    app.questions()
    page = app.page
    page.fill(DRAFT, "Why?")
    page.click(SUBMIT)
    page.wait_for_function("window.__requests.length === 1")
    page.fill("#jobDescriptionInput", "First posting")
    page.click("#addJobBtn")
    expect(page.locator("#toastHost")).to_contain_text("Answers are still being drafted")
    expect(page.locator("#jobDescriptionInput")).to_have_value("First posting")
    app.answer("Because.")
    expect(page.locator(".question-results textarea")).to_have_value("Because.")
    page.click("#addJobBtn")
    expect(page.locator(".job-item")).to_have_count(1)
    expect(page.locator(".question-results textarea")).to_have_value("Because.")


test_first_job_waits_for_standalone_answers.options = {"jobs": False}


def test_unreadable_bank_file_is_marked(app):
    """A bank file whose text could not be read says so, like the base letter and resume."""
    app.engine_down = True
    app.open()
    expect(app.page.locator("#bankFiles li")).to_contain_text("old.docx (couldn\u2019t be read")
    app.engine_down = False
    app.open()
    expect(app.page.locator("#bankFiles li")).to_contain_text("old.docx")
    expect(app.page.locator("#bankFiles li")).not_to_contain_text("be read")


test_unreadable_bank_file_is_marked.options = {"legacy": True}


def test_version_link_waits_for_answers(app):
    """The link to the main tool waits for answers, as it does for a run."""
    app.url = app.url.replace("index.html", "wordcraft-demo.html")
    app.open()
    app.questions()
    page = app.page
    page.fill(DRAFT, "Why?")
    page.click(SUBMIT)
    page.wait_for_function("window.__requests.length === 1")
    page.click("[data-version-link]")
    expect(page.locator("#toastHost")).to_contain_text("wait for your answers")
    app.answer("Because.")
    expect(page.locator(".question-results textarea")).to_have_value("Because.")
    page.click("[data-version-link]")
    page.wait_for_url("**/index.html")


def test_other_file_in_editor_can_be_left(app):
    """In the real editor, another file opened there is reported, never saved as ours, and can be closed."""
    app.context.add_init_script(
        "window.JSZip = class { file() {} async generateAsync() { return new Blob(['zip']); } };")
    note, button = open_editor(app)
    page = app.page
    type_in_editor(app, "Ours ")
    expect(note).to_contain_text("Edits saved")
    drafts = """async () => {
      const {createDocumentStore} = await import('/document-store.js');
      const store = await createDocumentStore();
      const draft = await store.getDraft('wordcraft:draft:a:result');
      store.close();
      return draft?.version ?? null;
    }"""
    saved = page.evaluate(drafts)
    assert saved
    open_file = """async () => {
      const bytes = new Uint8Array(await (await fetch('/tests/fixtures/wordcraft-export-b.docx')).arrayBuffer());
      await document.querySelector('#previewHost iframe').contentWindow.wordcraftLoad('other.docx', bytes);
    }"""
    page.evaluate(open_file)
    expect(note).to_contain_text("different file")
    expect(button).to_have_text("Return to application document")
    page.click("#downloadBtn")
    expect(page.locator("#toastHost")).to_contain_text("Exported")
    type_in_editor(app, "Theirs ")
    page.wait_for_function("""async () =>
      (await document.querySelector('#previewHost iframe').contentWindow.wordcraftState()).dirty""")
    page.click("#acceptAllChangesBtn")
    expect(page.locator("#toastHost")).to_contain_text("different file was opened")
    app.accept = False
    with page.expect_event("dialog"):
        button.click()
    expect(note).to_contain_text("different file")
    assert len(app.dialogs) == 1, app.dialogs
    app.accept = True
    button.click()
    expect(note).to_contain_text("save automatically")
    expect(button).to_be_hidden()
    assert page.evaluate(drafts) == saved
    type_in_editor(app, "Ours again ")
    expect(note).to_contain_text("Edits saved")
    assert page.evaluate(drafts) != saved
    page.evaluate(open_file)
    expect(note).to_contain_text("different file")
    button.click()
    expect(note).to_contain_text("save automatically")
    assert len(app.dialogs) == 2, app.dialogs


def test_late_editor_load_is_undone(app):
    """In the real editor, a document that loads after its time limit does not replace the selected one."""
    app.context.add_init_script("""
      const later = window.setTimeout;
      window.setTimeout = (run, ms, ...rest) => later.call(window, run, ms === 30000 ? 1500 : ms, ...rest);""")
    note, button = open_editor(app)
    page = app.page
    # Hold the next load past its time limit, as a hidden tab can, then let it finish.
    page.evaluate("""() => {
      const frame = document.querySelector('#previewHost iframe').contentWindow;
      const load = frame.wordcraftLoad;
      window.__loads = [];
      frame.wordcraftLoad = async (name, bytes) => {
        window.__loads.push(name);
        if (window.__loads.length === 1) await new Promise(resolve => { window.__resume = resolve; });
        return load(name, bytes);
      };
    }""")
    page.locator(".job-item-main", has_text="Second").click()
    expect(page.locator("#previewStatus")).to_contain_text("switch documents")
    expect(page.locator("#selectedJobTitle")).to_contain_text("Example")
    page.evaluate("window.__resume()")
    page.wait_for_function("window.__loads.length === 2")
    expect(note).to_contain_text("save automatically")
    expect(button).to_be_hidden()
    type_in_editor(app, "Still the first job ")
    expect(note).to_contain_text("Edits saved")
    keys = page.evaluate("""async () => {
      const {createDocumentStore} = await import('/document-store.js');
      const store = await createDocumentStore();
      const found = await Promise.all(['a', 'b'].map(id => store.getDraft(`wordcraft:draft:${id}:result`)));
      store.close();
      return found.map(Boolean);
    }""")
    assert keys == [True, False], keys


test_late_editor_load_is_undone.options = {"second": "done"}


def test_failed_editor_close_keeps_the_document(app):
    """In the real editor, a document that cannot be closed for Questions stays shown, with its error."""
    note, _ = open_editor(app)
    page = app.page
    page.evaluate("""() => {
      const element = document.querySelector('#previewHost iframe');
      const frame = element.contentWindow;
      const state = frame.wordcraftState;
      window.__lockedCalls = 0;
      frame.wordcraftState = (...args) => {
        // The save before switching asks first, then closing asks. Both run while the editor is locked.
        if (element.inert && ++window.__lockedCalls === 2) return Promise.reject(new Error('The editor stopped responding'));
        return state(...args);
      };
    }""")
    page.click("#previewQuestionsBtn")
    expect(page.locator("#previewStatus")).to_contain_text("Couldn’t switch documents")
    expect(page.locator("#previewStatus")).to_contain_text("The editor stopped responding")
    expect(page.locator("#previewCoverLetterBtn")).to_have_attribute("aria-pressed", "true")
    expect(page.locator("#previewHost iframe")).to_be_visible()
    expect(page.locator(DRAFT)).to_be_hidden()
    type_in_editor(app, "Still open ")
    expect(note).to_contain_text("Edits saved")
    app.questions()


def test_selection_during_a_document_change_explains(app):
    """Choosing a job or tab while a document is being saved says to wait, and changes nothing."""
    app.open()
    page = app.page
    page.evaluate("""() => {
      const read = Blob.prototype.arrayBuffer;
      const held = new Promise(resolve => { window.__release = resolve; });
      File.prototype.arrayBuffer = async function() { await held; return read.call(this); };
    }""")
    page.set_input_files("#baseFileInput", str(suite.ROOT / "tests/fixtures/wordcraft-export-b.docx"))
    expect(page.locator("#runSelectedBtn")).to_be_disabled()
    wait = "Wait for the current document action to finish, then try again."
    page.locator(".job-item-main", has_text="Second").click()
    expect(page.locator("#toastHost")).to_have_text(wait)
    expect(page.locator("#selectedJobTitle")).to_contain_text("Example")
    page.evaluate("document.querySelector('#toastHost').textContent = ''")
    page.click("#previewQuestionsBtn")
    expect(page.locator("#toastHost")).to_have_text(wait)
    expect(page.locator("#previewQuestionsBtn")).to_have_attribute("aria-pressed", "false")
    page.evaluate("window.__release()")
    expect(page.locator("#baseFileMeta")).to_contain_text("wordcraft-export-b.docx")
    expect(page.locator("#runSelectedBtn")).to_be_enabled()
    app.select("Second")
    app.questions()


test_selection_during_a_document_change_explains.options = {"second": "done"}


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
