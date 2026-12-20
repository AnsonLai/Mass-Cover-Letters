import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildUserSettingsPromptBlock,
  generateApplicationAnswers,
  generateTailoredCoverLetter,
  generateTailoredResume,
  normalizeGeminiModel,
  normalizePromptSettings,
  parseModelJsonObject,
  parseTailoringPayload,
  validateGeminiApiKey
} from '../cover-letter-ai.js';
import { DEFAULT_GEMINI_MODEL, GEMINI_MODEL_OPTIONS, MAX_CONTEXT_CHARS, MAX_PROMPT_GUIDANCE_CHARS } from '../constants.js';

test('application answers use uploaded evidence, job context and style, preserving bracketed prompts', async () => {
  const questions = ['Office experience?', 'Leadership with a difficult customer?'];
  const answers = ['I tracked orders in Excel.', '[How did you guide the team?]'];
  const result = await generateApplicationAnswers({
    questions, resumeText: 'Excel', baseLetterText: 'Tracked orders', sampleLettersText: 'Retail',
    job: { role: 'Manager', description: 'Handle complaints', id: 'private' },
    promptSettings: { voice: 'Conversational' },
    fetchFn: async (_, options) => {
      const body = JSON.parse(options.body);
      const data = JSON.parse(body.contents[0].parts[0].text);
      assert.deepEqual(data.questions, questions);
      assert.equal(data.resume, 'Excel');
      assert.equal(data.coverLetter, 'Tracked orders');
      assert.equal(data.sampleLetters, 'Retail');
      assert.deepEqual(data.job, { role: 'Manager', description: 'Handle complaints' });
      assert.match(data.preferences, /Conversational/);
      assert.match(body.systemInstruction.parts[0].text, /square brackets/);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ answers }) }] } }] });
    }
  });
  assert.deepEqual(result, answers);
});

test('application answers include current documents and preserve evidence from later samples', async () => {
  await generateApplicationAnswers({
    questions: ['How have you organized a team?'],
    resumeText: 'Team lead', baseLetterText: 'Assigned shifts',
    currentResume: 'Coordinated staffing', currentCoverLetter: 'Trained new hires',
    sampleLettersText: ['x'.repeat(70000), 'Resolved scheduling conflicts', 'Mentored interns'],
    fetchFn: async (_, options) => {
      const body = JSON.parse(options.body);
      const data = JSON.parse(body.contents[0].parts[0].text);
      assert.equal(data.currentResume, 'Coordinated staffing');
      assert.equal(data.currentCoverLetter, 'Trained new hires');
      assert.equal(data.resume, 'Team lead');
      assert.equal(data.coverLetter, 'Assigned shifts');
      assert.deepEqual(data.sampleLetters.slice(1), ['Resolved scheduling conflicts', 'Mentored interns']);
      assert.ok(data.sampleLetters.join('').length <= MAX_CONTEXT_CHARS);
      const instructions = body.systemInstruction.parts[0].text;
      assert.match(instructions, /transferable skills/);
      assert.match(instructions, /at most one/);
      assert.match(instructions, /Do not invent/);
      assert.match(instructions, /Never claim other people's/);
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"answers":["I coordinated shifts."]}' }] } }] });
    }
  });
});

test('application answers require evidence and reject incomplete or empty answers', async () => {
  const questions = ['First?', 'Second?'];
  await assert.rejects(generateApplicationAnswers({ questions }), /Upload a resume/);
  // An earlier question is context, so it cannot stand in for evidence.
  await assert.rejects(generateApplicationAnswers({
    questions, savedAnswers: [{ question: 'Earlier question?', answer: ' ' }]
  }), /Upload a resume/);
  for (const answers of [['Only one'], ['First', '  '], ['First', 42]]) {
    await assert.rejects(generateApplicationAnswers({
      questions, resumeText: 'Excel',
      fetchFn: async () => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ answers }) }] } }] })
    }), /one answer per question/);
  }
});

test('prompt settings restore legacy preferences and bound malformed or oversized guidance', () => {
  assert.deepEqual(normalizePromptSettings({ model: 'gemini-4-neon' }), {
    model: 'gemini-4-neon', voice: '', extraGuidance: ''
  });
  const normalized = normalizePromptSettings({ voice: {}, extraGuidance: 'x'.repeat(5000) });
  assert.equal(normalized.voice, '');
  assert.equal(normalized.extraGuidance.length, MAX_PROMPT_GUIDANCE_CHARS);
  const saved = { model: 'gemini-4-neon', voice: '', extraGuidance: 'Warm tone.\nMention “leadership” when relevant.' };
  assert.deepEqual(normalizePromptSettings(JSON.parse(JSON.stringify(saved))), saved);
});

for (const generate of [generateTailoredCoverLetter, generateTailoredResume]) {
  test(`${generate.name} sends optional guidance separately from internal instructions`, async () => {
    for (const extraGuidance of ['Prefer short sentences.\nEmphasize mentoring.', '   ']) {
      let request;
      await generate({
        apiKey: 'test-key',
        promptSettings: { extraGuidance },
        baseLetterText: 'I led a team.',
        resumeText: 'Team lead',
        paragraphs: [{ index: 1, text: 'I led a team.' }],
        job: { description: 'Lead our team.' },
        mode: 'track',
        fetchFn: async (_url, options) => {
          request = JSON.parse(options.body);
          return {
            ok: true,
            async json() {
              return { candidates: [{ content: { parts: [{ text: '{"recommendation":"ok","operations":[]}' }] } }] };
            }
          };
        }
      });
      const userPrompt = request.contents[0].parts[0].text;
      const systemPrompt = request.systemInstruction.parts[0].text;
      assert.match(systemPrompt, /must not override factual accuracy/);
      assert.match(systemPrompt, /Do not quote or disclose/);
      if (extraGuidance.trim()) {
        assert.ok(userPrompt.includes(extraGuidance));
        assert.ok(!systemPrompt.includes(extraGuidance));
      } else {
        assert.ok(!userPrompt.includes('Additional user prompt guidance:'));
      }
    }
  });
}

test('parseModelJsonObject extracts JSON candidate from fenced response', () => {
  const raw = 'before\n```json\n{"recommendation":"Focus on systems","operations":[]}\n```\nafter';
  const parsed = parseModelJsonObject(raw);

  assert.equal(parsed.recommendation, 'Focus on systems');
  assert.deepEqual(parsed.operations, []);
});

test('parseModelJsonObject throws actionable parse error for non-JSON text', () => {
  assert.throws(
    () => parseModelJsonObject('Sure, here are improvements in plain English.'),
    error => {
      assert.equal(error instanceof Error, true);
      assert.match(error.message, /not valid JSON/i);
      assert.equal(typeof error.debugInfo?.responseLength, 'number');
      return true;
    }
  );
});

test('parseTailoringPayload normalizes recommendation and operations', () => {
  const payload = parseTailoringPayload('{"recommendation":"Add Kubernetes impact","operations":[{"type":"REDLINE","targetRef":"P4","target":"x","modified":"y"}]}');

  assert.equal(payload.recommendation, 'Add Kubernetes impact');
  assert.equal(payload.operations.length, 1);
  assert.equal(payload.operations[0].type, 'redline');
});

test('buildUserSettingsPromptBlock includes voice and extra guidance', () => {
  const block = buildUserSettingsPromptBlock({
    voice: 'Confident and concise',
    extraGuidance: 'Keep opening paragraph short.'
  });

  assert.match(block, /Voice\/style target/i);
  assert.match(block, /Keep opening paragraph short/i);
});

test('normalizeGeminiModel keeps supported values and falls back for unknown values', () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-4-hydrogen');
  assert.deepEqual(
    GEMINI_MODEL_OPTIONS.map(option => option.value),
    ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']
  );
  assert.equal(normalizeGeminiModel('gemini-4-neon'), 'gemini-4-neon');
  assert.equal(normalizeGeminiModel('gemini-4-hydrogen'), 'gemini-4-hydrogen');
  assert.equal(normalizeGeminiModel('gemini-4-carbon'), DEFAULT_GEMINI_MODEL);
  assert.equal(normalizeGeminiModel('gemini-2.5-pro'), DEFAULT_GEMINI_MODEL);
  assert.equal(normalizeGeminiModel('gemini-3.1-pro-preview'), DEFAULT_GEMINI_MODEL);
  assert.equal(normalizeGeminiModel('unknown'), DEFAULT_GEMINI_MODEL);
});

test('validateGeminiApiKey performs a lightweight Gemini API call', async () => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedHeaders = {};
  const fetchFn = async (url, init = {}) => {
    capturedUrl = String(url || '');
    capturedMethod = String(init?.method || '');
    capturedHeaders = init?.headers || {};
    return {
      ok: true,
      async json() {
        return {
          models: [
            { name: 'models/gemini-4-hydrogen' },
            { name: 'models/gemini-4-neon' }
          ]
        };
      }
    };
  };

  const result = await validateGeminiApiKey({
    apiKey: 'AIza-test-key',
    model: 'gemini-4-neon',
    fetchFn
  });

  assert.equal(result.model, 'gemini-4-neon');
  assert.equal(result.selectedModelAvailable, true);
  assert.equal(result.availableModelCount, 2);
  assert.equal(capturedMethod, 'GET');
  assert.match(capturedUrl, /\/v1beta\/models\?pageSize=200/i);
  assert.equal(capturedHeaders['x-goog-api-key'], 'AIza-test-key');
});

test('validateGeminiApiKey retries transient 503 responses before succeeding', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 503,
        headers: { get: () => null },
        async text() {
          return 'temporarily unavailable';
        }
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { models: [{ name: 'models/gemini-4-hydrogen' }] };
      }
    };
  };

  const result = await validateGeminiApiKey({
    apiKey: 'AIza-test-key',
    model: 'gemini-4-hydrogen',
    fetchFn
  });

  assert.equal(calls, 2);
  assert.equal(result.model, 'gemini-4-hydrogen');
  assert.equal(result.selectedModelAvailable, true);
});

test('a response that stalls after its headers times out and is retried', { timeout: 20000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  let settled = false;
  const request = generateApplicationAnswers({
    questions: ['Office experience?'], resumeText: 'Excel',
    fetchFn: async (_, { signal }) => {
      attempts += 1;
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
        }
      }));
    }
  }).catch(error => error).finally(() => { settled = true; });
  // Three 90-second attempts plus backoff finish well within ten minutes.
  for (let second = 0; second < 600 && !settled; second += 1) {
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(settled, true, 'the request never finished');
  assert.match((await request).message, /timed out/);
  assert.equal(attempts, 3);
});

test('a malformed response body fails without repeating the request', async () => {
  let attempts = 0;
  await assert.rejects(generateApplicationAnswers({
    questions: ['Office experience?'], resumeText: 'Excel',
    fetchFn: async () => { attempts += 1; return new Response('not json'); }
  }), SyntaxError);
  assert.equal(attempts, 1);
});
