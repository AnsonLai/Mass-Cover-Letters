"""Run with python tests/phase-three-storage.py. Requires Playwright and Chrome.

Uses an isolated browser profile, synthetic DOCX fixtures and mocked Gemini.
Pass --baseline to demonstrate interrupted result writes on the previous commit.
"""

import hashlib
import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
from threading import Thread
from urllib.parse import urlsplit
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
BASELINE = "--baseline" in sys.argv
FIXTURES = {key: (ROOT / f"tests/fixtures/wordcraft-export-{key}.docx").read_bytes() for key in "ab"}
HASHES = {key: hashlib.sha256(value).hexdigest() for key, value in FIXTURES.items()}
RESPONSE = {"candidates": [{"content": {"parts": [{"text": json.dumps({
    "recommendation": "Synthetic generation", "operations": []
})}]}}]}
BASELINE_FILES = {
    name: subprocess.check_output(["git", "show", f"HEAD:{name}"], cwd=ROOT)
    for name in ["main.js", "document-store.js", "wordcraft-drafts.js", "wordcraft-session.js", "ui.js"]
} if BASELINE else {}

INIT = """
window.__errors = [];
window.addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason)));
window.docx = {async renderAsync(buffer, host) { host.textContent = 'Synthetic preview'; }};
window.__requests = [];
const fetchOriginal = window.fetch;
window.fetch = (url, options = {}) => {
  if (!String(url).startsWith('https://generativelanguage.googleapis.com/')) return fetchOriginal(url, options);
  return new Promise(resolve => window.__requests.push(resolve));
};
for (const operation of ['put', 'delete']) {
  const original = IDBObjectStore.prototype[operation];
  IDBObjectStore.prototype[operation] = function(...args) {
    const key = operation === 'put' ? args[1] : args[0];
    if (window.__failure && window.__failure.key === key && window.__failure.operation === operation) {
      window.__failure = null;
      window.__failed = true;
      throw new DOMException('Injected write failure at ' + key, 'QuotaExceededError');
    }
    return original.apply(this, args);
  };
}
"""

SEED = """
async () => {
  const {createDocumentStore} = await import('/document-store.js');
  const store = await createDocumentStore();
  localStorage.setItem('coverLetterAi.geminiApiKey', 'test-key');
  localStorage.setItem('coverLetterAi.apiKeyValidation', JSON.stringify({fingerprint:'test-k:8:-key'}));
  localStorage.setItem('coverLetterAi.welcomeSeen', 'true');
  localStorage.setItem('coverLetterAi.onboardingDismissed', 'true');
  const a = await (await fetch('/tests/fixtures/wordcraft-export-a.docx')).blob();
  const b = await (await fetch('/tests/fixtures/wordcraft-export-b.docx')).blob();
  for (const [key, blob] of [['base:source',a],['resume:source',a],['a:result',b],['a:resume-result',b],['a:result:pre-accept',b]]) {
    await store.putBlob(key, blob);
  }
  await store.putJson('a:details', {generation:'old'});
  const job = {id:'a', company:'Example', role:'Counsel', description:'Synthetic job',
    status:'done', generatedMode:'track', operationCount:2, coverLetterOperationCount:1,
    resumeOperationCount:1, hasAcceptBackup:{coverLetter:true,resume:false}};
  await store.putJson('session:state', {jobs:[job], selectedJobId:'a', baseDocument:{fileName:'base.docx'},
    resumeDocument:{fileName:'resume.docx'}, sampleDocuments:[]});
  store.close();
}
"""

READ = """
async () => {
  const {createDocumentStore} = await import('/document-store.js');
  const store = await createDocumentStore();
  const values = {};
  const digest = async blob => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
    b => b.toString(16).padStart(2,'0')).join('');
  for (const key of ['a:result','a:resume-result','a:result:pre-accept','a:resume-result:pre-accept']) {
    const blob = await store.getBlob(key);
    values[key] = blob ? await digest(blob) : null;
  }
  for (const key of ['a:details','session:state','wordcraft:draft:a:result:source-version','wordcraft:draft:a:resume-result:source-version']) {
    values[key] = await store.getJson(key);
  }
  store.close();
  return values;
}
"""


class Handler(SimpleHTTPRequestHandler):
    # Reuse connections. One per file can use up the sockets Windows allows.
    protocol_version = "HTTP/1.1"
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "application/javascript", ".js": "application/javascript"}

    def log_message(self, *_args):
        pass


class Server(ThreadingHTTPServer):
    # The default queue of 5 can refuse some of the modules a page requests at once.
    request_queue_size = 128


def run():
    server = Server(("127.0.0.1", 0), partial(Handler, directory=ROOT))
    Thread(target=server.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{server.server_port}"
    zip_path = next(path for path in [
        ROOT.parent / "Docx Redline JS/node_modules/jszip/dist/jszip.min.js",
        ROOT / "node_modules/jszip/dist/jszip.min.js",
    ] if path.exists())
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel="chrome")

        def open_page(entry):
            context = browser.new_context(accept_downloads=True, viewport={"width": 1500, "height": 960})
            context.add_init_script(INIT)

            def route_request(route):
                url = route.request.url
                path = urlsplit(url).path.lstrip("/")
                if url == origin + "/seed":
                    route.fulfill(body="<html></html>", content_type="text/html")
                elif path in BASELINE_FILES:
                    route.fulfill(body=BASELINE_FILES[path], content_type="application/javascript")
                elif url.endswith("/jszip.min.js"):
                    route.fulfill(path=zip_path, content_type="application/javascript")
                elif url.startswith(origin + "/"):
                    route.continue_()
                else:
                    route.abort()

            context.route("**/*", route_request)
            page = context.new_page()
            page.set_default_timeout(8000)
            page.goto(origin + "/seed")
            page.evaluate(SEED)
            page.goto(origin + "/" + entry)
            expect(page.locator("#baseFileMeta")).to_contain_text("base.docx")
            return page

        def fail_at(page, key, operation="put"):
            page.evaluate("failure => { window.__failed = false; window.__failure = failure; }", {
                "key": key, "operation": operation
            })

        def generate(page, fail=False):
            page.locator("#runSelectedBtn").click()
            page.wait_for_function("window.__requests.length >= 2")
            page.evaluate("payload => window.__requests.splice(0).forEach(reply => reply(new Response(JSON.stringify(payload), {status:200})))",
                          {"candidates": []} if fail else RESPONSE)
            expect(page.locator("#runSelectedBtn")).to_be_enabled()

        for entry in ["index.html", "wordcraft-demo.html"]:
            for key in ["a:result", "a:resume-result", "a:details", "session:state", "wordcraft:draft:a:result:source-version"]:
                page = open_page(entry)
                before = page.evaluate(READ)
                fail_at(page, key)
                generate(page)
                assert page.evaluate("window.__failed"), key
                after = page.evaluate(READ)
                artifacts = [name for name in before if name != "session:state"]
                changed = [name for name in artifacts if before[name] != after[name]]
                if BASELINE:
                    if key == "a:resume-result":
                        assert changed, "Expected the old separate writes to leave a partial result"
                        print(entry, "baseline partial result reproduced", changed, flush=True)
                        break
                else:
                    assert not changed, (key, changed)
                    job = after["session:state"]["jobs"][0]
                    assert job["status"] == "done" and job["generatedMode"] == "track"
                    assert job["hasAcceptBackup"]["coverLetter"]
                    assert "Injected write failure" in job["lastAttemptError"]
                    page.reload()
                    expect(page.locator("#downloadBtn")).to_be_enabled()
                    expect(page.locator("#recommendationText")).to_contain_text("previous saved documents")
                    with page.expect_download() as download:
                        page.locator("#downloadBtn").click()
                    with ZipFile(download.value.path()) as archive:
                        assert len(archive.namelist()) == 2
                        assert all(archive.read(name) == FIXTURES["b"] for name in archive.namelist())
                    assert not page.evaluate("window.__errors")
                page.context.close()
            if BASELINE:
                page.context.close()
                continue
            print(entry, "all five interrupted reruns rolled back and exported old documents", flush=True)

            page = open_page(entry)
            before = page.evaluate(READ)
            generate(page, fail=True)
            assert page.evaluate(READ)["a:result"] == before["a:result"]
            expect(page.locator("#downloadBtn")).to_be_enabled()
            generate(page)
            after = page.evaluate(READ)
            assert after["session:state"]["jobs"][0]["status"] == "done"
            assert after["session:state"]["jobs"][0]["lastAttemptError"] == ""
            assert after["a:result"] != before["a:result"]
            assert after["a:result:pre-accept"] is None
            assert after["a:details"] != before["a:details"]
            page.context.close()
            print(entry, "network failure preserves output and successful rerun replaces it", flush=True)

            page = open_page(entry)
            page.evaluate("""
              async () => {
                const {createDocumentStore} = await import('/document-store.js');
                const store = await createDocumentStore();
                const snapshot = await store.getJson('session:state');
                snapshot.jobs[0].status = 'queued';
                snapshot.jobs.push({id:'b',company:'Second',role:'Counsel',description:'Second synthetic job',status:'queued'});
                await store.putJson('session:state', snapshot);
                store.close();
              }
            """)
            page.reload()
            expect(page.locator("#jobList .job-item")).to_have_count(2)
            page.locator("#runMenuBtn").click()
            page.locator("#runAllBtn").click()
            page.wait_for_function("window.__requests.length >= 4")
            page.evaluate("payload => window.__requests.forEach(reply => reply(new Response(JSON.stringify(payload), {status:200})))", RESPONSE)
            expect(page.locator("#runSelectedBtn")).to_be_enabled()
            assert [job["status"] for job in page.evaluate(READ)["session:state"]["jobs"]] == ["done", "done"]
            page.reload()
            expect(page.locator("#jobList .is-complete")).to_have_count(2)
            page.context.close()
            print(entry, "parallel workers preserve both committed job records", flush=True)

            for action in ["acceptAllChangesBtn", "undoAcceptBtn"]:
                for key, operation in [("a:result", "put"), ("a:result:pre-accept", "put" if action == "acceptAllChangesBtn" else "delete"),
                                       ("wordcraft:draft:a:result:source-version", "put"), ("session:state", "put")]:
                    page = open_page(entry)
                    before = page.evaluate(READ)
                    fail_at(page, key, operation)
                    page.locator("#" + action).click()
                    page.wait_for_function("window.__failed")
                    expect(page.locator("#toastHost")).to_contain_text("failed")
                    after = page.evaluate(READ)
                    assert before == after, (action, key)
                    page.reload()
                    expect(page.locator("#undoAcceptBtn")).to_be_visible()
                    page.context.close()
            print(entry, "Accept and Undo roll back result, backup, epoch and snapshot together", flush=True)

            page = open_page(entry)
            page.locator("#acceptAllChangesBtn").click()
            expect(page.locator("#toastHost")).to_contain_text("Accepted")
            accepted = page.evaluate(READ)
            assert accepted["a:result"] != HASHES["b"]
            page.reload()
            expect(page.locator("#undoAcceptBtn")).to_be_visible()
            page.locator("#undoAcceptBtn").click()
            expect(page.locator("#toastHost")).to_have_text("Restored tracked-changes version.")
            assert page.evaluate(READ)["a:result"] == HASHES["b"]
            page.context.close()

            page = open_page(entry)
            other = page.context.new_page()
            other.goto(origin + "/" + entry)
            expect(other.locator("#baseFileMeta")).to_contain_text("base.docx")
            page.locator("#acceptAllChangesBtn").click()
            expect(page.locator("#toastHost")).to_contain_text("Accepted")
            winner = page.evaluate(READ)
            other.locator("#undoAcceptBtn").click()
            expect(other.locator("#toastHost")).to_contain_text("another tab")
            assert page.evaluate(READ) == winner
            other.reload()
            expect(other.locator("#undoAcceptBtn")).to_be_visible()
            other.locator("#undoAcceptBtn").click()
            expect(other.locator("#toastHost")).to_have_text("Restored tracked-changes version.")
            assert page.evaluate(READ)["a:result"] == HASHES["b"]
            page.context.close()
            print(entry, "stale tab rejected and reload recovered Undo", flush=True)

            page = open_page(entry)
            page.locator("#runSelectedBtn").click()
            page.wait_for_function("window.__requests.length >= 2")
            page.locator("#jobDescriptionInput").fill("Another queued job")
            page.locator("#addJobBtn").click()
            expect(page.locator("#jobList .job-item")).to_have_count(2)
            page.reload()
            expect(page.locator("#downloadBtn")).to_be_enabled()
            saved = page.evaluate(READ)
            assert saved["session:state"]["jobs"][0]["status"] == "done"
            assert saved["a:result"] == HASHES["b"]
            page.context.close()
            print(entry, "interrupted rerun restores the previous committed output", flush=True)

            page = open_page(entry)
            other = page.context.new_page()
            other.goto(origin + "/" + entry)
            expect(other.locator("#baseFileMeta")).to_contain_text("base.docx")
            for tab in [page, other]:
                tab.locator("#runSelectedBtn").click()
                tab.wait_for_function("window.__requests.length >= 2")
            page.evaluate("payload => window.__requests.forEach(reply => reply(new Response(JSON.stringify(payload), {status:200})))", RESPONSE)
            expect(page.locator("#runSelectedBtn")).to_be_enabled()
            winner = page.evaluate(READ)
            other.evaluate("payload => window.__requests.forEach(reply => reply(new Response(JSON.stringify(payload), {status:200})))", RESPONSE)
            expect(other.locator("#runSelectedBtn")).to_be_enabled()
            expect(other.locator("#toastHost")).to_contain_text("another tab")
            assert page.evaluate(READ) == winner
            assert not other.evaluate("window.__errors")
            page.context.close()
            print(entry, "only one conflicting generation commits across tabs", flush=True)

            page = open_page(entry)
            page.locator("#runSelectedBtn").click()
            page.wait_for_function("window.__requests.length >= 2")
            await_draft = """
                async () => {
                  const {createDocumentStore} = await import('/document-store.js');
                  const {saveDraft, sourceFingerprint} = await import('/wordcraft-drafts.js');
                  const store = await createDocumentStore();
                  await saveDraft(store, 'a:result', await sourceFingerprint(store, 'a:result', await store.getBlob('a:result')),
                    await store.getBlob('base:source'));
                }
            """
            other = page.context.new_page()
            other.goto(origin + "/seed")
            other.evaluate(await_draft)
            page.evaluate("payload => window.__requests.forEach(reply => reply(new Response(JSON.stringify(payload), {status:200})))", RESPONSE)
            expect(page.locator("#runSelectedBtn")).to_be_enabled()
            expect(page.locator("#toastHost")).to_contain_text("another tab")
            assert page.evaluate(READ)["a:result"] == HASHES["b"]
            page.context.close()
            print(entry, "a new manual draft blocks a conflicting generation commit", flush=True)

            page = open_page(entry)
            other = page.context.new_page()
            other.goto(origin + "/" + entry)
            expect(other.locator("#baseFileMeta")).to_contain_text("base.docx")
            for tab in [page, other]:
                tab.evaluate("""
                async () => {
                  const {createDocumentStore} = await import('/document-store.js');
                  const {createWordcraftSession} = await import('/wordcraft-session.js');
                  const store = await createDocumentStore();
                  window.__bridgeState = {documentId:1, revision:0, dirty:false};
                  window.__acks = 0;
                  window.__session = createWordcraftSession({store, bridge:{
                    state: async () => ({...window.__bridgeState}),
                    load: async () => ({...window.__bridgeState}),
                    snapshot: async () => ({...window.__bridgeState, bytes:new TextEncoder().encode(window.__draftText)}),
                    acknowledge: async () => { window.__acks++; return true; }
                  }});
                  await window.__session.open({key:'a:result',filename:'letter.docx',sourceBlob:await store.getBlob('a:result')});
                  window.__bridgeState.revision++;
                  window.__bridgeState.dirty = true;
                }""")
            fail_at(page, "wordcraft:draft:a:result")
            error = page.evaluate("async () => { window.__draftText = 'first'; try { await window.__session.flush(); } catch(e) { return e.message; }}")
            assert "Injected write failure" in error
            assert page.evaluate("window.__acks") == 0
            page.evaluate("async () => { await window.__session.flush(); }")
            assert page.evaluate("window.__acks") == 1
            error = other.evaluate("async () => { window.__draftText = 'second'; try { await window.__session.flush(); } catch(e) { return e.name; }}")
            assert error == "ConflictError"
            assert other.evaluate("window.__acks") == 0
            assert page.evaluate("""async () => {
                const {createDocumentStore} = await import('/document-store.js');
                return (await (await createDocumentStore()).getDraft('wordcraft:draft:a:result')).blob.text();
            }""") == "first"
            page.context.close()
            print(entry, "failed draft write stays unacknowledged and a second tab cannot overwrite it", flush=True)

            page = open_page(entry)
            other = page.context.new_page()
            other.goto(origin + "/" + entry)
            expect(other.locator("#baseFileMeta")).to_contain_text("base.docx")
            page.locator("#settingsBtn").click()
            page.once("dialog", lambda dialog: dialog.accept())
            page.locator("#clearAllDataBtn").click()
            expect(page.locator("#baseFileMeta")).to_contain_text("No base")
            assert page.evaluate(READ)["a:result"] is None
            other.locator("#undoAcceptBtn").click()
            expect(other.locator("#toastHost")).to_contain_text("No tracked-changes backup")
            assert page.evaluate(READ)["a:result"] is None
            page.context.close()
            print(entry, "reset clears stored documents with another tab open", flush=True)

        browser.close()
    server.shutdown()


if __name__ == "__main__":
    run()
