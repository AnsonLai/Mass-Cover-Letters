"""Run with python tests/state-regressions.py. Requires Playwright and Chrome.

Covers draft recovery after a failed save, and renaming a job while it is
generating or while the page is loading. Uses synthetic data and mocked Gemini.
Pass test names or an entry page to run only those.
"""

from functools import partial
from http.server import ThreadingHTTPServer
import importlib.util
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

SETUP = """async ({jobs, samples}) => {
  const {createDocumentStore} = await import('/document-store.js');
  const store = await createDocumentStore();
  const session = await store.getJson('session:state');
  if (!jobs) Object.assign(session, {jobs: [], selectedJobId: ''});
  if (samples) {
    session.sampleDocuments = [{id:'s1', fileName:'bank.txt', storageKey:'sample:source:s1'}];
    await store.putBlob('sample:source:s1', new Blob(['Trained six colleagues.'], {type:'text/plain'}));
    await store.putJson('sample:source:s1:text', 'Trained six colleagues.');
  }
  await store.putJson('session:state', session);
  store.close();
  localStorage.setItem('coverLetterAi.documentEditing', 'false');
}"""
READ = """async key => {
  const {createDocumentStore} = await import('/document-store.js');
  const store = await createDocumentStore();
  const value = await store.getJson(key);
  store.close();
  return value;
}"""


class App:
    def __init__(self, browser, origin, entry, jobs=True, samples=False):
        self.url = f"{origin}/{entry}"
        self.held = None
        context = browser.new_context(viewport={"width": 1500, "height": 960})
        context.add_init_script(suite.INIT)

        def route_request(route):
            url = route.request.url
            if url == origin + "/seed":
                route.fulfill(body="<html></html>", content_type="text/html")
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
        self.page.on("dialog", lambda dialog: dialog.accept())
        self.page.goto(origin + "/seed")
        self.page.evaluate(suite.SEED)
        self.page.evaluate(SETUP, {"jobs": jobs, "samples": samples})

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
    page.evaluate("""response => {
      for (const resolve of window.__requests.splice(0)) resolve(new Response(JSON.stringify(response)));
    }""", suite.RESPONSE)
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


def main():
    tests = [value for name, value in globals().items() if name.startswith("test_")]
    entries = [entry for entry in ENTRIES if entry in sys.argv] or ENTRIES
    chosen = [name for name in sys.argv[1:] if name not in ENTRIES]
    failures = 0
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(suite.Handler, directory=suite.ROOT))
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
