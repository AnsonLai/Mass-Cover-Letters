import {
  APP_VERSION,
  DEFAULT_GEMINI_MODEL,
  GEMINI_MODEL_OPTIONS,
  JOB_STATUS_LABELS,
  MAX_BASE_LETTER_CHARS,
  MAX_CONTEXT_CHARS,
  OPERATION_BATCH_SIZE,
  REDLINE_CAP,
  STORAGE_KEYS
} from './constants.js';
import {
  generateApplicationAnswers,
  generateTailoredCoverLetter,
  generateTailoredResume,
  normalizeGeminiModel,
  normalizePromptSettings,
  validateGeminiApiKey
} from './cover-letter-ai.js?v=audit-3';
import {
  acceptAllTrackedChangesInZip,
  applyOperationsInBatches,
  createArchiveBlob,
  downloadBlob,
  extractDocumentParagraphs,
  generateBlobFromZip,
  ingestDocxFile,
  loadDocxZipFromBlob,
  normalizeAndFilterOperations,
  reconcileOperationsWithParagraphs,
  isTargetingFailure,
  summarizeOperationFailures,
  summarizeOperationWarnings,
  renderPreviewFromBlob
} from './docx-engine.js?v=audit-3';
import {
  createDocumentStore
} from './document-store.js?v=audit-3';
import { fingerprintBlob, readDraftBlob, readDraftDocument, readDocuments, documentChecks, draftKeyFor } from './wordcraft-drafts.js?v=2026-12-11-atomic';
import { createTailoringSourceCache } from './tailoring-source-cache.js';
import { attachAnswerSave } from './answer-save.js?v=audit-3';
import {
  readBankText, createSampleSearch, retrieveJobSamples, normalizedAnswer, sampleTextKey, hasUnfinishedPrompt,
  PROMPT_PATTERN, SAVED_ANSWERS_KEY, olderVersions, isAnswerSaved, saveAnswer, editAnswer, markAnswerChecked
} from './experience-bank.js?v=audit-3';
import { exportSamples, readSampleBackup } from './sample-backup.js?v=audit-3';
import { questionKey, questionCheck, questionOwnerCheck, saveQuestionDraft, questionContext, readQuestionSources } from './question-drafts.js?v=audit-3';
import {
  isTourActive,
  startGuidedTour
} from './tour.js?v=audit-3';
import {
  formatJobDisplayName,
  getReportableEditWarnings,
  getUiRefs,
  renderJobList,
  renderSelectedJob,
  setActionEnabled,
  setDropZoneActive,
  setModeButtons,
  setPreviewModeChip,
  setPreviewTypeButtons,
  setPreviewStatus,
  showProgressStrip,
  hideProgressStrip,
  setStatusBanner,
  showToast
} from './ui.js?v=audit-3';

const AUTHOR_NAME = 'Application Station';
const RUN_ALL_CONCURRENCY = 2;
const UNREADABLE_NOTE = ' (couldn’t be read. Reload, or upload it again.)';
const BASE_SOURCE_KEY = 'base:source';
const RESUME_SOURCE_KEY = 'resume:source';
const SAMPLE_SOURCE_KEY_PREFIX = 'sample:source';
const SESSION_STATE_KEY = 'session:state';
const DOCUMENT_EDITING_KEY = 'coverLetterAi.documentEditing';
let usesWordcraftPreview = false;
let wordcraftPreviewModule;
let selectedPreviewVersion = 0;
let selectionRequest = 0;
let wordcraftPreviewQueue = Promise.resolve();
let changingDocumentEditing = false;
let pendingDocumentMutations = 0;
let documentMutation = Promise.resolve();
let apiValidationRequest = 0;
let sessionRevision = null;
let sessionWriteQueue = Promise.resolve();
let sessionReady = false;
let startupFailed = false;
const tailoringSources = createTailoringSourceCache({
  openDocument: bytes => loadDocxZipFromBlob(new Blob([bytes])),
  extractParagraphs: extractDocumentParagraphs
});

function editingPreferenceKey() {
  const namespace = document.documentElement.dataset.documentStore;
  return namespace ? `${DOCUMENT_EDITING_KEY}:${namespace}` : DOCUMENT_EDITING_KEY;
}

function applyDocumentEditingMode(enabled) {
  usesWordcraftPreview = Boolean(enabled);
  document.documentElement.dataset.previewEngine = enabled ? 'wordcraft' : 'standard';
}

async function changeDocumentEditing(refs, enabled) {
  const toggle = document.getElementById('documentEditingToggle');
  if (!sessionReady || changingDocumentEditing || state.isRunning || pendingDocumentMutations) {
    if (toggle) toggle.checked = usesWordcraftPreview;
    return;
  }
  changingDocumentEditing = true;
  refreshControls(refs);
  try {
    if (!enabled && usesWordcraftPreview) {
      const cleared = await queueWordcraftPreview(async () => {
        if (!await flushEditorBeforeAction(refs)) return false;
        await (await wordcraftPreviewModule)?.clearWordcraftPreview(refs.previewHost);
        refs.previewHost.replaceChildren();
        applyDocumentEditingMode(false);
        return true;
      });
      if (!cleared) {
        if (toggle) toggle.checked = true;
        return;
      }
    }
    applyDocumentEditingMode(enabled);
    if (toggle) toggle.checked = enabled;
    try { localStorage.setItem(editingPreferenceKey(), String(enabled)); } catch { /* Use the setting for this tab. */ }
    const rendered = await renderSelectedPreview(refs);
    if (enabled && rendered === false) {
      applyDocumentEditingMode(false);
      if (toggle) toggle.checked = false;
      try { localStorage.setItem(editingPreferenceKey(), 'false'); } catch { /* Use the fallback for this tab. */ }
      return;
    }
    setStatusBanner(refs, enabled ? 'Document editing enabled. Edits are saved and included in exports.' : 'Lightweight preview enabled. Saved edits are still included in exports.', 'info');
  } catch (error) {
    if (toggle) toggle.checked = usesWordcraftPreview;
    setStatusBanner(refs, `Couldn’t change document editing: ${error?.message || String(error)}`, 'error');
  } finally {
    changingDocumentEditing = false;
    refreshControls(refs);
  }
}

function queueWordcraftPreview(operation) {
  const result = wordcraftPreviewQueue.then(operation);
  wordcraftPreviewQueue = result.catch(() => {});
  return result;
}

function getWordcraftModule() {
  wordcraftPreviewModule ||= import('./wordcraft-preview.js?v=audit-3').catch(error => {
    wordcraftPreviewModule = null;
    throw error;
  });
  return wordcraftPreviewModule;
}

async function effectiveDocumentBlob(key) {
  const blob = await state.store.getBlob(key);
  return blob ? readDraftBlob(state.store, key, blob) : blob;
}

async function flushEditorBeforeAction(refs, options = {}) {
  if (!usesWordcraftPreview || !wordcraftPreviewModule) return true;
  try {
    await (await wordcraftPreviewModule).flushWordcraftPreview(refs.previewHost, options);
    return true;
  } catch (error) {
    console.warn('[WordCraft action blocked]', error);
    setStatusBanner(refs, error.name === 'ForeignDocumentError' ? error.message
      : 'Your edits could not be saved. Retry saving before switching documents or exporting.', 'error');
    return false;
  }
}

async function setEditorEditingEnabled(refs, enabled) {
  if (usesWordcraftPreview && wordcraftPreviewModule) {
    (await wordcraftPreviewModule).setWordcraftEditingEnabled(refs.previewHost, enabled);
  }
}

const ONBOARDING_STEPS = ['api', 'docs', 'job', 'generate'];

const state = createAppState();
const sampleSearch = createSampleSearch();

function createAppState() {
  return {
    editMode: 'track',
    theme: 'light',
    includeComments: false,
    promptSettings: {
      model: DEFAULT_GEMINI_MODEL,
      voice: '',
      extraGuidance: ''
    },
    baseDocument: {
      fileName: '',
      paragraphs: []
    },
    resumeDocument: {
      fileName: '',
      paragraphs: []
    },
    sampleDocuments: [],
    savedAnswers: [],
    jobs: [],
    selectedJobId: null,
    previewType: 'coverLetter',
    isValidatingApiKey: false,
    onboarding: {
      dismissed: false,
      forcedOpen: false,
      expanded: false,
      completedToastShown: false
    },
    // Open name forms by job ID, with the text typed so far, so selecting another job keeps it.
    jobNameEdits: new Map(),
    isRunning: false,
    store: null
  };
}

/* ---------------------------------------------------------------------------
   Quill, the mascot. The SVG is injected by mascot.js (classic script); moods
   are pure CSS (styles.css "QUILL MASCOT" section). This block only decides
   WHICH mood fits the app state and what the speech bubble says.
   Personality rule: Quill never frowns — errors and empty states get 'soft'.
--------------------------------------------------------------------------- */
const mascot = {
  dock: null,
  avatar: null,
  bubble: null,
  revertTimer: null
};

function initMascot() {
  mascot.dock = document.getElementById('mascotDock');
  mascot.avatar = document.getElementById('mascotAvatar');
  mascot.bubble = document.getElementById('mascotBubble');
  if (typeof globalThis.asMountMascots === 'function') globalThis.asMountMascots();
}

function mascotIdleMood() {
  return state.isRunning ? 'writing' : 'happy';
}

function setMascotMood(mood, message = '', revertMs = 6000) {
  if (!mascot.avatar) return;
  if (mascot.revertTimer) {
    clearTimeout(mascot.revertTimer);
    mascot.revertTimer = null;
  }
  mascot.avatar.dataset.mood = mood;
  if (mascot.bubble) {
    mascot.bubble.textContent = String(message || '');
    mascot.bubble.hidden = !message;
    if (message) {
      // Retrigger the bubble's pop-in animation on repeat messages.
      mascot.bubble.style.animation = 'none';
      void mascot.bubble.offsetWidth;
      mascot.bubble.style.animation = '';
    }
  }
  if (revertMs > 0) {
    mascot.revertTimer = setTimeout(() => {
      mascot.revertTimer = null;
      if (!mascot.avatar) return;
      mascot.avatar.dataset.mood = mascotIdleMood();
      if (mascot.bubble) mascot.bubble.hidden = true;
    }, revertMs);
  }
}

function refreshMascotDock() {
  if (!mascot.dock) return;
  // Quill greets center stage in the empty preview; once a base letter is in,
  // he pops into his corner dock and stays.
  mascot.dock.hidden = !state.baseDocument.fileName;
}

function createJobId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `job-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function inferJobMetadataFromDescription(description) {
  const text = String(description || '');
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  const companyMatch = text.match(/(?:^|\n)\s*company\s*:\s*(.+)$/im);
  const roleMatch = text.match(/(?:^|\n)\s*(?:role|title|position|job title)\s*:\s*(.+)$/im);
  if (companyMatch || roleMatch) {
    return {
      company: String(companyMatch?.[1] || '').trim(),
      role: String(roleMatch?.[1] || '').trim()
    };
  }

  const firstLine = lines[0] || '';
  if (firstLine.includes('|')) {
    const [company, role] = firstLine.split('|').map(part => String(part || '').trim());
    return { company: company || '', role: role || '' };
  }

  const dashParts = firstLine.split(' - ').map(part => part.trim()).filter(Boolean);
  if (dashParts.length >= 2) {
    return { company: dashParts[0], role: dashParts[1] };
  }

  const atMatch = firstLine.match(/^(.+?)\s+at\s+(.+)$/i);
  if (atMatch) {
    return { role: String(atMatch[1] || '').trim(), company: String(atMatch[2] || '').trim() };
  }

  return { company: '', role: '' };
}

export function createCoverLetterJob({ company, role, description }) {
  const id = createJobId();
  const normalizedDescription = String(description || '').trim();
  const inferred = inferJobMetadataFromDescription(normalizedDescription);
  const normalizedCompany = String(company || '').trim() || inferred.company;
  const normalizedRole = String(role || '').trim() || inferred.role;

  return {
    id,
    company: normalizedCompany,
    role: normalizedRole,
    description: normalizedDescription,
    status: 'queued',
    generatedMode: 'track',
    hasAcceptBackup: { coverLetter: false, resume: false },
    recommendation: '',
    coverLetterOperationCount: 0,
    resumeOperationCount: 0,
    operationCount: 0,
    failedOperationCount: 0,
    failedOperations: [],
    applyWarnings: [],
    validationError: '',
    runtime: {
      error: null
    },
    storage: {
      resultKey: `${id}:result`,
      resumeResultKey: `${id}:resume-result`,
      detailsKey: `${id}:details`
    }
  };
}

export function filterDocxFiles(fileList) {
  return Array.from(fileList || []).filter(file => /\.docx$/i.test(String(file?.name || '')));
}

export function getNextRunnableJob(jobs) {
  return (Array.isArray(jobs) ? jobs : [])
    .find(job => ['queued', 'retry'].includes(String(job?.status || '').toLowerCase())) || null;
}

function sanitizeFileNamePart(value) {
  return String(value || '')
    .replace(/[_]+/g, ' ')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
}

const UPPERCASE_FILE_NAME_TOKENS = new Set([
  'AI',
  'API',
  'CEO',
  'CFO',
  'COO',
  'CTO',
  'HR',
  'LLC',
  'LTD',
  'ML',
  'NLP',
  'QA',
  'R&D',
  'UI',
  'UK',
  'USA',
  'UX',
  'VP'
]);

function toTitleCase(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  // Tokenize on whitespace before any lowercasing so mixed-case proper nouns
  // (McKinsey, iOS, DevOps) pass through unchanged. Only fully-lowercase or
  // fully-uppercase tokens get title-cased.
  return raw
    .split(/\s+/)
    .map(token => {
      if (UPPERCASE_FILE_NAME_TOKENS.has(token.toUpperCase())) return token.toUpperCase();
      if (/^[ivxlcdm]+$/i.test(token) && token.length <= 6) return token.toUpperCase();

      const isAllLower = /^[a-z]+$/.test(token);
      const isAllUpper = /^[A-Z]+$/.test(token);
      if (isAllLower || isAllUpper) {
        return token
          .toLowerCase()
          .replace(/\b[a-z]/g, letter => letter.toUpperCase());
      }
      return token;
    })
    .join(' ');
}

function buildMonthYearSuffix(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const year = String(now.getFullYear());
  return `${month}${year}`;
}

export function buildOutputFileName(job, now = new Date()) {
  const company = toTitleCase(sanitizeFileNamePart(job?.company)) || 'Company';
  const role = toTitleCase(sanitizeFileNamePart(job?.role)) || 'Role';
  const monthYear = buildMonthYearSuffix(now);
  return `${company} - ${role} - Cover Letter - ${monthYear}.docx`;
}

export function buildResumeOutputFileName(job, now = new Date()) {
  const company = toTitleCase(sanitizeFileNamePart(job?.company)) || 'Company';
  const role = toTitleCase(sanitizeFileNamePart(job?.role)) || 'Role';
  const monthYear = buildMonthYearSuffix(now);
  return `${company} - ${role} - Resume - ${monthYear}.docx`;
}

function buildJobBundleName(job) {
  const company = sanitizeFileNamePart(job?.company) || 'company';
  const role = sanitizeFileNamePart(job?.role) || 'role';
  return `${company}-${role}-application-pack.zip`;
}

function buildSampleSourceKey(sampleId) {
  return `${SAMPLE_SOURCE_KEY_PREFIX}:${String(sampleId || '')}`;
}

export function normalizePersistedJob(rawJob) {
  const source = rawJob && typeof rawJob === 'object' ? rawJob : {};
  const id = String(source.id || createJobId());
  const storage = source.storage && typeof source.storage === 'object' ? source.storage : {};

  const rawStatus = String(source.status || 'queued').toLowerCase();
  // In-flight statuses get persisted whenever anything calls persistSessionState
  // mid-run. On reload they would otherwise be stuck forever (unrunnable),
  // so coerce them to 'retry'. queued/done/partial/failed/retry are kept as-is.
  const inflightStatuses = new Set(['preparing', 'tailoring', 'applying']);
  const validStatuses = new Set([
    'queued',
    'preparing',
    'tailoring',
    'applying',
    'done',
    'partial',
    'failed',
    'retry'
  ]);
  const status = inflightStatuses.has(rawStatus)
    ? 'retry'
    : (validStatuses.has(rawStatus) ? rawStatus : 'queued');

  const rawMode = String(source.generatedMode || '').trim().toLowerCase();
  const generatedMode = rawMode === 'direct' ? 'direct' : 'track';

  const rawBackup = source.hasAcceptBackup && typeof source.hasAcceptBackup === 'object' ? source.hasAcceptBackup : {};
  const hasAcceptBackup = {
    coverLetter: Boolean(rawBackup.coverLetter),
    resume: Boolean(rawBackup.resume)
  };

  return {
    id,
    company: String(source.company || '').trim(),
    role: String(source.role || '').trim(),
    description: String(source.description || '').trim(),
    status,
    generatedMode,
    hasAcceptBackup,
    recommendation: String(source.recommendation || '').trim(),
    coverLetterOperationCount: Number(source.coverLetterOperationCount || 0),
    resumeOperationCount: Number(source.resumeOperationCount || 0),
    operationCount: Number(source.operationCount || 0),
    failedOperationCount: Number(source.failedOperationCount || 0),
    failedOperations: Array.isArray(source.failedOperations) ? source.failedOperations.map(String) : [],
    applyWarnings: Array.isArray(source.applyWarnings) ? source.applyWarnings.map(String) : [],
    validationError: String(source.validationError || ''),
    lastAttemptError: String(source.lastAttemptError || ''),
    runtime: {
      error: null
    },
    storage: {
      resultKey: String(storage.resultKey || `${id}:result`),
      resumeResultKey: String(storage.resumeResultKey || `${id}:resume-result`),
      detailsKey: String(storage.detailsKey || `${id}:details`)
    }
  };
}

function getSelectedJob() {
  return state.jobs.find(job => job.id === state.selectedJobId) || null;
}

function hasBaseDocument() {
  return Boolean(state.baseDocument.fileName);
}

function hasResumeDocument() {
  return Boolean(state.resumeDocument.fileName);
}

function getQueuedJobs() {
  return state.jobs.filter(job => ['queued', 'retry'].includes(job.status));
}

function hasCompletedJobs() {
  return state.jobs.some(job => job.status === 'done' || job.status === 'partial');
}

function getStoredApiKey() {
  try {
    return localStorage.getItem(STORAGE_KEYS.GEMINI_API_KEY) || '';
  } catch {
    return '';
  }
}

function setStoredApiKey(apiKey) {
  try {
    if (apiKey) localStorage.setItem(STORAGE_KEYS.GEMINI_API_KEY, apiKey);
    else localStorage.removeItem(STORAGE_KEYS.GEMINI_API_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function getStoredPromptSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.PROMPT_SETTINGS);
    if (!raw) return { ...state.promptSettings };
    return normalizePromptSettings(JSON.parse(raw));
  } catch {
    return { ...state.promptSettings };
  }
}

function setStoredPromptSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEYS.PROMPT_SETTINGS, JSON.stringify(normalizePromptSettings(settings)));
  } catch {
    // Ignore storage errors.
  }
}

function getStoredEditMode() {
  try {
    const mode = localStorage.getItem(STORAGE_KEYS.EDIT_MODE);
    if (mode === 'direct') return 'direct';
    if (mode === 'track') return 'track';
    return 'track';
  } catch {
    return 'track';
  }
}

function setStoredEditMode(mode) {
  try {
    localStorage.setItem(STORAGE_KEYS.EDIT_MODE, mode === 'track' ? 'track' : 'direct');
  } catch {
    // Ignore storage errors.
  }
}

function getStoredTheme() {
  try {
    const value = localStorage.getItem(STORAGE_KEYS.THEME);
    return value === 'dark' || value === 'light' ? value : null;
  } catch {
    return null;
  }
}

function setStoredTheme(theme) {
  try {
    localStorage.setItem(STORAGE_KEYS.THEME, theme === 'dark' ? 'dark' : 'light');
  } catch {
    // Ignore storage errors.
  }
}

function applyTheme(refs, theme) {
  const isDark = theme === 'dark';
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  refs.themeToggleBtn.textContent = isDark ? '☀' : '🌙';
  refs.themeToggleBtn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
  refs.themeToggleBtn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
  refs.themeToggleBtn.title = isDark ? 'Switch to light mode' : 'Switch to dark mode';
}

function getStoredIncludeComments() {
  try {
    return localStorage.getItem(STORAGE_KEYS.INCLUDE_COMMENTS) === '1';
  } catch {
    return false;
  }
}

function setStoredIncludeComments(value) {
  try {
    if (value) localStorage.setItem(STORAGE_KEYS.INCLUDE_COMMENTS, '1');
    else localStorage.removeItem(STORAGE_KEYS.INCLUDE_COMMENTS);
  } catch {
    // Ignore storage errors.
  }
}

function getApiKeyFingerprint(apiKey) {
  const normalized = String(apiKey || '').trim();
  if (!normalized) return '';
  const start = normalized.slice(0, 6);
  const end = normalized.slice(-4);
  return `${start}:${normalized.length}:${end}`;
}

function getStoredApiKeyValidation() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.API_KEY_VALIDATION);
    if (!raw) return { fingerprint: '', validatedAt: '' };
    const parsed = JSON.parse(raw);
    return {
      fingerprint: String(parsed?.fingerprint || '').trim(),
      validatedAt: String(parsed?.validatedAt || '').trim()
    };
  } catch {
    return { fingerprint: '', validatedAt: '' };
  }
}

// A validated key that the browser refused to store. It works until the page closes.
let unstoredValidatedKey = '';

function setStoredApiKeyValidation(apiKey) {
  const fingerprint = getApiKeyFingerprint(apiKey);
  if (!fingerprint) {
    clearStoredApiKeyValidation();
    return;
  }

  try {
    localStorage.setItem(STORAGE_KEYS.API_KEY_VALIDATION, JSON.stringify({
      fingerprint,
      validatedAt: new Date().toISOString()
    }));
  } catch {
    // Storage is blocked or full.
  }
  unstoredValidatedKey = '';
  if (!hasValidatedApiKey(apiKey)) unstoredValidatedKey = apiKey.trim();
}

function clearStoredApiKeyValidation() {
  unstoredValidatedKey = '';
  try {
    localStorage.removeItem(STORAGE_KEYS.API_KEY_VALIDATION);
  } catch {
    // Ignore storage errors.
  }
}

function hasValidatedApiKey(apiKey) {
  const fingerprint = getApiKeyFingerprint(apiKey);
  if (!fingerprint) return false;
  if (apiKey.trim() === unstoredValidatedKey) return true;
  if (apiKey.trim() !== getStoredApiKey()) return false;
  const stored = getStoredApiKeyValidation();
  return stored.fingerprint === fingerprint;
}

function getStoredOnboardingDismissed() {
  try {
    return localStorage.getItem(STORAGE_KEYS.ONBOARDING_DISMISSED) === '1';
  } catch {
    return false;
  }
}

function setStoredOnboardingDismissed(value) {
  try {
    if (value) localStorage.setItem(STORAGE_KEYS.ONBOARDING_DISMISSED, '1');
    else localStorage.removeItem(STORAGE_KEYS.ONBOARDING_DISMISSED);
  } catch {
    // Ignore storage errors.
  }
}

function getStoredWelcomeSeen() {
  try {
    return localStorage.getItem(STORAGE_KEYS.WELCOME_SEEN) === '1';
  } catch {
    return false;
  }
}

function setStoredWelcomeSeen(value) {
  try {
    if (value) localStorage.setItem(STORAGE_KEYS.WELCOME_SEEN, '1');
    else localStorage.removeItem(STORAGE_KEYS.WELCOME_SEEN);
  } catch {
    // Ignore storage errors.
  }
}

function setStoredTourState(status, step = 0) {
  try {
    localStorage.setItem(STORAGE_KEYS.TOUR_STATE, JSON.stringify({
      version: 1,
      status: status === 'completed' ? 'completed' : 'skipped',
      step: Number(step || 0),
      at: new Date().toISOString()
    }));
  } catch {
    // Ignore storage errors.
  }
}

function getStoredSidebarWidth() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SIDEBAR_WIDTH);
    const parsed = Number.parseInt(String(raw || ''), 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function setStoredSidebarWidth(width) {
  try {
    const parsed = Number.parseInt(String(width || ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      localStorage.setItem(STORAGE_KEYS.SIDEBAR_WIDTH, String(parsed));
    }
  } catch {
    // Ignore storage errors.
  }
}

function isCompactLayout() {
  return globalThis.matchMedia?.('(max-width: 1280px)')?.matches || false;
}

function getSidebarWidthBounds() {
  const min = 280;
  const max = Math.max(min + 20, Math.min(620, Math.floor((globalThis.innerWidth || 1280) * 0.56)));
  return { min, max };
}

function clampSidebarWidth(width) {
  const parsed = Number.parseInt(String(width || ''), 10);
  if (!Number.isFinite(parsed)) return 340;
  const { min, max } = getSidebarWidthBounds();
  return Math.max(min, Math.min(max, parsed));
}

function applySidebarWidth(refs, width, options = {}) {
  const persist = Boolean(options?.persist);

  if (isCompactLayout()) {
    refs.workspace.style.removeProperty('--sidebar-width');
    return;
  }

  const clamped = clampSidebarWidth(width);
  refs.workspace.style.setProperty('--sidebar-width', `${clamped}px`);
  refs.sidebarResizeHandle.setAttribute('aria-valuemin', String(getSidebarWidthBounds().min));
  refs.sidebarResizeHandle.setAttribute('aria-valuemax', String(getSidebarWidthBounds().max));
  refs.sidebarResizeHandle.setAttribute('aria-valuenow', String(clamped));

  if (persist) {
    setStoredSidebarWidth(clamped);
  }
}

function wireSidebarResizer(refs) {
  const handle = refs.sidebarResizeHandle;
  const getCurrentSidebarWidth = () => Math.round(refs.sidebar.getBoundingClientRect().width);
  let drag = null;

  const finishDrag = (persist = false) => {
    if (!drag) return;
    const { pointerId } = drag;
    drag = null;
    document.body.classList.remove('is-resizing');
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    if (persist) applySidebarWidth(refs, getCurrentSidebarWidth(), { persist: true });
  };

  handle.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || isCompactLayout()) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, startX: event.clientX, startWidth: getCurrentSidebarWidth() };
    document.body.classList.add('is-resizing');
  });
  handle.addEventListener('pointermove', event => {
    if (drag?.pointerId !== event.pointerId) return;
    applySidebarWidth(refs, drag.startWidth + event.clientX - drag.startX);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    handle.addEventListener(type, event => {
      if (drag?.pointerId === event.pointerId) finishDrag(type === 'pointerup');
    });
  }

  handle.addEventListener('keydown', event => {
    if (isCompactLayout()) return;

    const current = getCurrentSidebarWidth();
    const step = event.shiftKey ? 36 : 14;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      applySidebarWidth(refs, current - step, { persist: true });
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      applySidebarWidth(refs, current + step, { persist: true });
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      applySidebarWidth(refs, getSidebarWidthBounds().min, { persist: true });
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      applySidebarWidth(refs, getSidebarWidthBounds().max, { persist: true });
    }
  });

  const storedWidth = getStoredSidebarWidth();
  applySidebarWidth(refs, storedWidth || 340);

  globalThis.addEventListener('resize', () => {
    if (isCompactLayout()) {
      finishDrag();
      refs.workspace.style.removeProperty('--sidebar-width');
      return;
    }
    applySidebarWidth(refs, getStoredSidebarWidth() || getCurrentSidebarWidth());
  });
}

function populateModelSelect(refs) {
  refs.modelSelect.replaceChildren();
  for (const optionDef of GEMINI_MODEL_OPTIONS) {
    const option = document.createElement('option');
    option.value = optionDef.value;
    option.textContent = optionDef.label;
    refs.modelSelect.appendChild(option);
  }
}

function refreshControls(refs) {
  refs.questionsPanel.inert = pendingDocumentMutations > 0;
  const editingToggle = document.getElementById('documentEditingToggle');
  if (editingToggle) editingToggle.disabled = state.isRunning || changingDocumentEditing;
  const hasApiKey = Boolean(refs.apiKeyInput.value.trim());
  const selectedJob = getSelectedJob();
  const hasCompletedSelection = Boolean(selectedJob && ['done', 'partial'].includes(String(selectedJob.status || '')));
  // Accept All only applies to results generated in Track Changes mode (B6).
  const isTrackResult = String(selectedJob?.generatedMode || 'track') === 'track';
  const canAcceptCoverLetter = Boolean(hasCompletedSelection && isTrackResult && Number(selectedJob?.coverLetterOperationCount || 0) > 0);
  const canAcceptResume = Boolean(hasCompletedSelection && isTrackResult && Number(selectedJob?.resumeOperationCount || 0) > 0);
  const canAcceptPreviewChanges = state.previewType === 'resume' ? canAcceptResume : canAcceptCoverLetter;
  const documentActionPending = changingDocumentEditing || pendingDocumentMutations > 0;
  const canStartGeneration = sessionReady && hasApiKey && hasBaseDocument() && !state.isRunning && !documentActionPending;
  const canRunAll = canStartGeneration && state.jobs.length > 0;
  const canRunSelected = canStartGeneration && Boolean(selectedJob);
  const canExportSelected = Boolean(selectedJob && ['done', 'partial'].includes(selectedJob.status));
  const canExportAll = hasCompletedJobs();
  const runDisabledReason = (!hasBaseDocument() || state.jobs.length === 0)
    ? 'Add a job and upload a base letter first'
    : (!hasApiKey ? 'Save your Gemini API key in Settings first' : (
      state.isRunning ? 'Generation already running' : (documentActionPending ? 'Wait for the document action to finish' : '')
    ));

  setActionEnabled(refs, 'runAllBtn', canRunAll);
  setActionEnabled(refs, 'runMenuBtn', canRunAll);
  setActionEnabled(refs, 'runSelectedBtn', canRunSelected);
  setActionEnabled(refs, 'downloadBtn', canExportSelected);
  setActionEnabled(refs, 'downloadAllBtn', canExportAll);
  setActionEnabled(refs, 'downloadMenuBtn', canExportAll);
  setActionEnabled(refs, 'acceptAllChangesBtn', canAcceptPreviewChanges && !state.isRunning);
  setActionEnabled(refs, 'clearSamplesBtn', state.sampleDocuments.length > 0 && !state.isRunning);
  const canTransfer = sessionReady && !documentActionPending && !state.isRunning && !refs.sampleBackupStatus.hasAttribute('aria-busy');
  refs.importSamplesBtn.disabled = !canTransfer;
  refs.exportSamplesBtn.disabled = !canTransfer || !(state.sampleDocuments.length || state.savedAnswers.length);
  setActionEnabled(refs, 'clearApplicationsBtn', state.jobs.length > 0 && !state.isRunning);
  refs.runSelectedBtn.title = canRunSelected ? '' : runDisabledReason;
  const redoesAll = state.jobs.length > 0 && !getQueuedJobs().length;
  // A run empties the queue as it goes, so keep the label it started with.
  if (!state.isRunning) refs.runAllBtn.textContent = redoesAll ? 'Redo All' : 'Generate All';
  refs.runAllBtn.title = !canRunAll ? runDisabledReason
    : redoesAll ? 'Regenerates every application and replaces any edits you made' : '';
  refs.runMenuBtn.title = canRunAll ? '' : runDisabledReason;
  refs.downloadBtn.title = canExportSelected ? '' : 'Generate a tailored letter first';
  refs.downloadAllBtn.title = canExportAll ? '' : 'Generate a tailored letter first';
  refs.downloadMenuBtn.title = canExportAll ? '' : 'Generate a tailored letter first';
  refs.acceptAllChangesBtn.hidden = !canAcceptPreviewChanges;

  // Undo Accept (B5): visible only when a backup exists for the currently
  // previewed document of the selected job.
  const canUndoAccept = Boolean(
    selectedJob
    && !state.isRunning
    && (state.previewType === 'resume'
      ? selectedJob.hasAcceptBackup?.resume
      : selectedJob.hasAcceptBackup?.coverLetter)
  );
  if (refs.undoAcceptBtn) {
    refs.undoAcceptBtn.hidden = !canUndoAccept;
  }
  const keyValidated = hasApiKey && hasValidatedApiKey(refs.apiKeyInput.value);
  refs.apiKeyValidationChip.textContent = keyValidated ? '✓ Validated' : 'Not validated';
  refs.apiKeyValidationChip.dataset.status = keyValidated ? 'validated' : 'pending';
}

function closeActionMenu(refs, type) {
  const menuKey = type === 'run' ? 'runMenu' : 'downloadMenu';
  const btnKey = type === 'run' ? 'runMenuBtn' : 'downloadMenuBtn';
  refs[menuKey].hidden = true;
  refs[btnKey].setAttribute('aria-expanded', 'false');
}

function closeAllActionMenus(refs) {
  closeActionMenu(refs, 'run');
  closeActionMenu(refs, 'download');
}

function toggleActionMenu(refs, type) {
  const menuKey = type === 'run' ? 'runMenu' : 'downloadMenu';
  const btnKey = type === 'run' ? 'runMenuBtn' : 'downloadMenuBtn';
  const otherType = type === 'run' ? 'download' : 'run';
  const menu = refs[menuKey];
  const button = refs[btnKey];
  const shouldOpen = menu.hidden;

  closeActionMenu(refs, otherType);
  menu.hidden = !shouldOpen;
  button.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
}

function openSettingsModal(refs) {
  refs.settingsModal.hidden = false;
}

function closeSettingsModal(refs) {
  refs.settingsModal.hidden = true;
}

function getFocusableChildren(root) {
  return [...root.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(node => !node.disabled && !node.hidden);
}

function openWelcomeModal(refs) {
  refs.welcomeModal.hidden = false;
  refs.welcomeTourBtn.focus();
}

function closeWelcomeModal(refs) {
  refs.welcomeModal.hidden = true;
  document.body.focus?.();
}

function completeWelcome(refs) {
  setStoredWelcomeSeen(true);
  closeWelcomeModal(refs);
}

function startTour(refs) {
  refs.questionSetupBtn.setAttribute('aria-expanded', 'true');
  closeSettingsModal(refs);
  closeWelcomeModal(refs);
  state.onboarding.expanded = false;
  state.onboarding.forcedOpen = false;
  startGuidedTour({
    refs,
    onDone: result => {
      setStoredTourState(result.status, result.step);
      refreshOnboarding(refs);
    }
  });
  refreshOnboarding(refs);
}

function getOnboardingProgress(refs) {
  const hasApiKey = Boolean(refs.apiKeyInput.value.trim());
  const isApiValidated = hasApiKey && hasValidatedApiKey(refs.apiKeyInput.value);
  const questions = state.previewType === 'questions';
  const draft = questionDrafts.get(getSelectedJob()?.id ?? null);
  const steps = {
    api: isApiValidated,
    docs: hasBaseDocument() || (questions && (hasResumeDocument() || state.sampleDocuments.length > 0 || state.savedAnswers.length > 0)),
    job: questions ? hasQuestions(draft) : state.jobs.length > 0,
    generate: questions ? Boolean(draft?.data.items?.length) : hasCompletedJobs()
  };
  const completeCount = ONBOARDING_STEPS.filter(step => steps[step]).length;
  const nextStep = ONBOARDING_STEPS.find(step => !steps[step]) || null;
  return {
    steps,
    completeCount,
    totalCount: ONBOARDING_STEPS.length,
    allComplete: completeCount === ONBOARDING_STEPS.length,
    nextStep
  };
}

function setOnboardingStep(refs, stepKey, isComplete) {
  const map = {
    api: ['onboardingStepApi', 'onboardingStepApiStatus'],
    docs: ['onboardingStepDocs', 'onboardingStepDocsStatus'],
    job: ['onboardingStepJob', 'onboardingStepJobStatus'],
    generate: ['onboardingStepGenerate', 'onboardingStepGenerateStatus']
  };
  const [itemRef, statusRef] = map[stepKey] || [];
  if (!itemRef || !statusRef) return;
  refs[itemRef].classList.toggle('complete', Boolean(isComplete));
  refs[statusRef].textContent = isComplete ? 'Done' : 'Pending';
}

function refreshOnboarding(refs) {
  const progress = getOnboardingProgress(refs);
  const questions = state.previewType === 'questions';
  refs.onboardingStepDocs.querySelector('.onboarding-step-label').textContent = questions
    ? '2. Add a document or use your Experience Bank' : '2. Upload your base cover letter';
  refs.onboardingStepJob.querySelector('.onboarding-step-label').textContent = questions
    ? '3. Paste an application question' : '3. Add one job description';
  refs.onboardingStepGenerate.querySelector('.onboarding-step-label').textContent = questions
    ? '4. Generate answers' : '4. Generate your first tailored output';

  setOnboardingStep(refs, 'api', progress.steps.api);
  setOnboardingStep(refs, 'docs', progress.steps.docs);
  setOnboardingStep(refs, 'job', progress.steps.job);
  setOnboardingStep(refs, 'generate', progress.steps.generate);

  const hints = {
    api: 'Open Settings, add your Gemini key, then click Save Key.',
    docs: questions ? 'Add a resume, cover letter or Experience Bank file.' : 'Upload your base cover letter (.docx) in Source Documents.',
    job: questions ? 'Paste one application question per line.' : 'Paste a job description and click Add Job.',
    generate: questions ? 'Click Generate Answers to draft your responses.' : 'Click Generate to produce your first tailored output.'
  };
  const nextHint = progress.nextStep ? hints[progress.nextStep] : 'All quick-start steps are complete.';
  refs.onboardingHint.textContent = `${progress.completeCount}/${progress.totalCount} complete. ${nextHint}`;
  refs.onboardingPrimaryBtn.textContent = progress.allComplete ? 'Close Guide' : 'Take Me To Next Step';
  refs.onboardingPrimaryBtn.disabled = state.isValidatingApiKey;
  refs.onboardingCloseBtn.hidden = false;
  refs.onboardingDismissBtn.hidden = false;
  refs.onboardingBackdrop.hidden = true;
  refs.onboardingProgressText.textContent = `Setup ${progress.completeCount}/${progress.totalCount}`;
  refs.onboardingPillBtn.setAttribute('aria-expanded', state.onboarding.expanded ? 'true' : 'false');

  // Finishing the question steps leaves the cover letter steps to do.
  if (progress.allComplete && !questions && !state.onboarding.completedToastShown && !state.onboarding.dismissed && !state.onboarding.forcedOpen) {
    state.onboarding.completedToastShown = true;
    state.onboarding.dismissed = true;
    setStoredOnboardingDismissed(true);
    showToast(refs, "Setup complete — you're ready to tailor at scale 🎉", 'success', 3600);
  }

  const shouldShow = !isTourActive() && (
    state.onboarding.forcedOpen || (!state.onboarding.dismissed && !progress.allComplete)
  );
  refs.onboardingModal.hidden = !shouldShow;
  refs.onboardingModal.classList.toggle('is-expanded', Boolean(shouldShow && state.onboarding.expanded));
  refs.onboardingModal.classList.toggle('is-collapsed', Boolean(shouldShow && !state.onboarding.expanded));
}

function openOnboardingModal(refs) {
  state.onboarding.forcedOpen = true;
  state.onboarding.expanded = true;
  refreshOnboarding(refs);
}

function closeOnboardingModal(refs, options = {}) {
  const dismiss = Boolean(options?.dismiss);
  if (dismiss) {
    state.onboarding.dismissed = true;
    setStoredOnboardingDismissed(true);
    refs.onboardingModal.hidden = true;
  } else {
    state.onboarding.expanded = false;
  }
  state.onboarding.forcedOpen = false;
  refreshOnboarding(refs);
}

function jumpToElement(element) {
  if (!element || typeof element.scrollIntoView !== 'function') return;
  element.scrollIntoView({
    behavior: 'smooth',
    block: 'center'
  });
}

function pulseGuideTarget(element, options = {}) {
  if (!(element instanceof Element)) return;

  const variant = options?.variant === 'section' ? 'section' : 'control';
  const className = variant === 'section' ? 'guide-pulse-section' : 'guide-pulse-control';
  const durationMs = Number(options?.durationMs ?? 1300);

  element.classList.remove('guide-pulse-section', 'guide-pulse-control');
  // Restart animation when pulsing the same target repeatedly.
  void element.offsetWidth;
  element.classList.add(className);

  if (!Number.isFinite(durationMs) || durationMs <= 0) return;

  const existingTimer = element.__guidePulseTimer;
  if (existingTimer) {
    clearTimeout(existingTimer);
  }
  element.__guidePulseTimer = setTimeout(() => {
    element.classList.remove('guide-pulse-section', 'guide-pulse-control');
    element.__guidePulseTimer = null;
  }, durationMs);
}

function handleOnboardingPrimaryAction(refs) {
  const progress = getOnboardingProgress(refs);
  if (progress.allComplete) {
    closeOnboardingModal(refs, { dismiss: true });
    return;
  }

  if (progress.nextStep === 'api') {
    openSettingsModal(refs);
    refs.apiKeyInput.focus();
    pulseGuideTarget(refs.apiKeyInput);
    setStatusBanner(refs, 'Save your Gemini API key to continue (validation runs automatically).', 'info');
    return;
  }

  if (progress.nextStep === 'docs') {
    refs.questionSetupBtn.setAttribute('aria-expanded', 'true');
    jumpToElement(refs.sourcePanel);
    pulseGuideTarget(refs.sourcePanel, { variant: 'section', durationMs: 1700 });
    setStatusBanner(refs, state.previewType === 'questions' ? 'Add a resume, cover letter or Experience Bank file.' : 'Upload your base cover letter to continue.', 'info');
    return;
  }

  if (state.previewType === 'questions') {
    refs.questionSetupBtn.setAttribute('aria-expanded', 'false');
    const target = refs.questionsPanel.querySelector(progress.nextStep === 'job' ? 'form textarea' : 'button[type=submit]');
    target.focus();
    jumpToElement(target);
    pulseGuideTarget(target);
    return;
  }

  if (progress.nextStep === 'job') {
    jumpToElement(refs.jobInputPanel);
    refs.jobDescriptionInput.focus();
    pulseGuideTarget(refs.jobInputPanel, { variant: 'section', durationMs: 1700 });
    setStatusBanner(refs, 'Add one job description to continue.', 'info');
    return;
  }

  const targetRunButton = refs.runSelectedBtn.disabled ? refs.runAllBtn : refs.runSelectedBtn;
  jumpToElement(targetRunButton);
  targetRunButton.focus();
  pulseGuideTarget(targetRunButton);
  setStatusBanner(refs, 'Click Generate to create your first tailored output.', 'info');
}

function getApiValidationFailureMessage(error) {
  const rawMessage = String(error?.message || 'Unknown error');
  if (/401|403|permission_denied|api key not valid|invalid api key/i.test(rawMessage)) {
    return 'Invalid API key or this API key does not have Gemini API access.';
  }
  if (/429|resource_exhausted|quota|rate/i.test(rawMessage)) {
    return 'Key is valid, but quota/rate limits are currently exceeded.';
  }
  return rawMessage.length > 200 ? `${rawMessage.slice(0, 197)}...` : rawMessage;
}

async function validateApiKeyInput(refs) {
  const apiKey = refs.apiKeyInput.value.trim();
  const model = state.promptSettings.model;
  const request = ++apiValidationRequest;
  const isCurrent = () => request === apiValidationRequest && apiKey === refs.apiKeyInput.value.trim();

  state.isValidatingApiKey = true;
  refreshControls(refs);
  refreshOnboarding(refs);

  try {
    const result = await validateGeminiApiKey({ apiKey, model });
    if (!isCurrent()) return;
    setStoredApiKeyValidation(apiKey);
    if (model !== state.promptSettings.model) {
      setStatusBanner(refs, 'Gemini API key validated.', 'success');
    } else if (result.selectedModelAvailable) {
      setStatusBanner(refs, `Gemini API key validated. Selected model: ${result.model}.`, 'success');
    } else {
      setStatusBanner(
        refs,
        `Gemini API key validated, but ${result.model} is not available for this key. Choose another model in Settings.`,
        'warn'
      );
    }
  } catch (error) {
    if (isCurrent()) setStatusBanner(refs, `API key validation failed: ${getApiValidationFailureMessage(error)}`, 'error');
  } finally {
    if (request === apiValidationRequest) {
      state.isValidatingApiKey = false;
      renderUi(refs);
    }
  }
}

const questionDrafts = new Map();
// Answers read a job's tailored documents, so a job is either being tailored or being
// answered, never both. The draft without a job uses the ID null.
const draftingAnswers = new Set();
const generatingJobs = new Set();
const detachedEdits = new Map();

function questionSelectionKey() {
  return `coverLetterAi.questionSelection:${document.documentElement.dataset.documentStore || 'default'}`;
}

function hasQuestions(draft) {
  return Boolean(draft?.recovery || draft?.data.input?.trim() || draft?.data.items?.length);
}

function pendingQuestionKey(id) {
  return `${questionSelectionKey()}:${questionKey(id)}`;
}

function pendingQuestionKeys() {
  try {
    return Object.keys(sessionStorage).filter(key => key.startsWith(`${questionSelectionKey()}:questions:`));
  } catch { return []; }
}

const UNSAVED_DRAFT = 'Could not save this draft. Copy your edits before leaving.';

function updateQuestionDraft(draft, changes) {
  const key = pendingQuestionKey(draft.id);
  // An immediate reload can abort IndexedDB before its version check completes.
  // Keep a tab-local copy until the transaction commits.
  draft.pendingVersions ??= new Set();
  draft.failedVersions ??= new Set();
  const previous = draft.data.version ?? null;
  draft.pendingVersions.add(previous);
  const { data, saved } = saveQuestionDraft(state.store, draft.id, draft.data, changes,
    [questionOwnerCheck(draft.id, SESSION_STATE_KEY)]);
  draft.data = data;
  try {
    sessionStorage.setItem(key, JSON.stringify({
      data, revision: sessionRevision, previous: [...new Set([...draft.pendingVersions, draft.savedVersion])]
    }));
  } catch { /* IndexedDB remains the primary store. */ }
  draft.notice.textContent = 'Saving…';
  saved.then(() => {
    draft.pendingVersions.delete(previous);
    draft.savedVersion = data.version;
    if (draft.data === data) {
      draft.unsaved = false;
      try { sessionStorage.removeItem(key); } catch { /* Storage may be restricted. */ }
      showQuestionSaveStatus(draft);
    }
  }).catch(error => {
    draft.pendingVersions.delete(previous);
    draft.failedVersions.add(data.version);
    if (draft.data !== data) return;
    // This version was never stored. The next save must build on the one that was.
    draft.data = { ...data, version: draft.savedVersion };
    if (error.name === 'ConflictError' && !error.reason && draft.failedVersions.has(previous)) {
      // Only our own failed save caused this conflict, so save the latest text again.
      updateQuestionDraft(draft, {});
      return;
    }
    draft.unsaved = true;
    draft.notice.textContent = error.reason === 'owner'
      ? `${draft.id === null ? 'A job was added' : 'This job was removed'} in another tab, so this draft isn’t saved. Copy your text, then reload.`
      : error.name === 'ConflictError' ? 'Another tab changed this draft. Copy your edits before reloading.' : UNSAVED_DRAFT;
  });
}

async function restoreQuestionDrafts() {
  const ids = [null, ...state.jobs.map(job => job.id)];
  const { json } = await state.store.readRecords({ json: [SESSION_STATE_KEY, ...ids.map(questionKey)] });
  if ((json[SESSION_STATE_KEY]?.revision ?? null) !== sessionRevision) {
    throw new Error('Saved applications changed while loading. Reload this page.');
  }
  const currentKeys = new Set(ids.map(pendingQuestionKey));
  for (const key of pendingQuestionKeys()) {
    if (!currentKeys.has(key)) {
      try { detachedEdits.set(key, JSON.parse(sessionStorage.getItem(key)).data); } catch { /* Invalid recovery copy. */ }
    }
  }
  for (const id of ids) {
    let data = json[questionKey(id)];
    const key = pendingQuestionKey(id);
    let pending;
    try { pending = JSON.parse(sessionStorage.getItem(key)); } catch { /* No recovery copy. */ }
    const canApply = pending?.data && pending.revision === sessionRevision
      && pending.previous?.includes(data?.version ?? null);
    if (pending?.data && !data && !canApply) {
      const archive = `${key}:recovery:${pending.data.version}`;
      try {
        sessionStorage.setItem(archive, JSON.stringify(pending));
        sessionStorage.removeItem(key);
        detachedEdits.set(archive, pending.data);
      } catch { detachedEdits.set(key, pending.data); }
      continue;
    }
    if (canApply) {
      try {
        await state.store.atomicUpdate({
          checks: [questionCheck(id, data), { key: SESSION_STATE_KEY, field: 'revision', expected: sessionRevision }],
          json: [[questionKey(id), pending.data]]
        });
      } catch (error) {
        if (error.name === 'ConflictError') throw error;
        // Storage still refuses the text. Open it as an unsaved draft, and keep this tab's copy.
        const version = data?.version ?? null;
        questionDrafts.set(id, { id, data: { ...pending.data, version }, recovery: null, savedVersion: version, unsaved: true });
        continue;
      }
      data = pending.data;
    }
    // A conflicting version belongs to a different edit. Keep both until the
    // user chooses, and never restore a deleted record from an older session.
    const recovery = data && pending?.data?.version && pending.data.version !== data.version
      ? pending.data : null;
    if (pending && !recovery) {
      try { sessionStorage.removeItem(key); } catch { /* Storage may be restricted. */ }
    }
    if (data) questionDrafts.set(id, { id, data, recovery, savedVersion: data.version ?? null });
  }
  try {
    const selection = sessionStorage.getItem(questionSelectionKey());
    const id = JSON.parse(selection);
    if (selection && (id === null ? !state.jobs.length : ids.includes(id))) {
      state.selectedJobId = id;
      state.previewType = 'questions';
    }
  } catch { /* Use the saved document selection. */ }
}

function showQuestionSaveStatus(draft) {
  draft.notice.textContent = !state.store.isPersistent
    ? 'Browser storage unavailable. Copy your work before leaving.'
    : draft.unsaved ? UNSAVED_DRAFT : hasQuestions(draft) ? 'Draft saved in this browser.' : '';
}

// A non-interactive backdrop highlights prompts without altering the textarea's
// plain text, native selection, undo history or clipboard contents.
function createAnswerEditor(field, tools) {
  const editor = document.createElement('span');
  editor.className = 'answer-editor';
  const backdrop = document.createElement('span');
  backdrop.className = 'answer-highlights';
  backdrop.setAttribute('aria-hidden', 'true');
  editor.append(backdrop, field);

  const count = document.createElement('span');
  count.className = 'answer-count';
  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'answer-jump';
  tools.append(count, jump);
  const syncScroll = () => {
    backdrop.scrollTop = field.scrollTop;
    backdrop.scrollLeft = field.scrollLeft;
  };
  let prompts = [];
  const update = () => {
    const text = field.value;
    const words = text.match(/\S+/g)?.length || 0;
    count.textContent = `${words} ${words === 1 ? 'word' : 'words'}`;
    prompts = [...text.matchAll(PROMPT_PATTERN)];
    jump.hidden = !prompts.length;
    jump.textContent = prompts.length === 1 ? 'Fill in detail' : `${prompts.length} details to fill in`;
    backdrop.replaceChildren();
    let offset = 0;
    for (const match of prompts) {
      const mark = document.createElement('mark');
      mark.textContent = match[0];
      backdrop.append(text.slice(offset, match.index), mark);
      offset = match.index + match[0].length;
    }
    backdrop.append(text.slice(offset), '\u200b');
    syncScroll();
  };
  jump.addEventListener('click', () => {
    const match = prompts.find(item => item.index >= field.selectionEnd) || prompts[0];
    if (!match) return;
    field.focus();
    field.setSelectionRange(match.index, match.index + match[0].length);
  });
  field.addEventListener('scroll', syncScroll);
  field.addEventListener('input', update);
  update();
  return editor;
}

async function saveCompletedAnswer(refs, question, answer, unreviewed) {
  if (!state.store.isPersistent) throw new Error('Browser storage is unavailable. Copy this answer before leaving.');
  if (!answer.trim() || hasUnfinishedPrompt(answer)) throw new Error('Finish the answer before saving.');
  if (pendingDocumentMutations) throw new Error('Finish the current document change and try again.');
  await persistSessionState({ changeAnswers: items => saveAnswer(items, { question, answer, unreviewed }) });
  protectBankStorage();
  renderUi(refs);
}

// Ask the browser not to evict the bank when disk space runs low. Asked once per
// visit, and only after something was saved, because Firefox shows a prompt.
let storageProtectionRequested = false;
function protectBankStorage() {
  if (storageProtectionRequested || !state.store.isPersistent) return;
  storageProtectionRequested = true;
  navigator.storage?.persist?.().catch(() => {});
}

// Text being edited in the bank, by answer ID. Kept here so redrawing the list cannot lose it.
const savedAnswerEdits = new Map();
const savingAnswers = new Set();

function warnBeforeLeaving(event) {
  const unsavedEdit = state.savedAnswers.some(item => savedAnswerEdits.has(item.id)
    && savedAnswerEdits.get(item.id).trim() !== item.answer.trim());
  const unsavedDraft = [...questionDrafts.values()].some(draft => draft.unsaved
    || (!state.store.isPersistent && hasQuestions(draft)));
  if (state.isRunning || draftingAnswers.size || unsavedEdit || unsavedDraft) event.preventDefault();
}

function renderSavedAnswers(refs) {
  const panel = refs.savedAnswersPanel;
  panel.hidden = !state.savedAnswers.length;
  const version = JSON.stringify(state.savedAnswers.map(item => [item.id, item.savedAt, item.unreviewed]));
  if (panel.dataset.version === version) return;
  panel.dataset.version = version;
  panel.querySelector('summary').textContent = `Saved answers (${state.savedAnswers.length})`;
  const list = panel.querySelector('ul');
  const older = olderVersions(state.savedAnswers);
  const makeButton = (text, label, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary-btn mini-btn';
    button.textContent = text;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return button;
  };
  list.replaceChildren(...state.savedAnswers.map((item, index) => {
    const row = document.createElement('li');
    const focusRow = () => (list.children[index] || list.lastElementChild)?.querySelector('button') || refs.samplesDropZone;
    // Text typed or a button pressed during a save would be lost with the old row.
    const lock = () => {
      for (const button of row.querySelectorAll('button')) button.disabled = true;
      for (const field of row.querySelectorAll('textarea')) field.readOnly = true;
    };
    const change = async (changeAnswers, done, failed) => {
      savingAnswers.add(item.id);
      lock();
      try {
        await persistSessionState({ changeAnswers });
        savingAnswers.delete(item.id);
        savedAnswerEdits.delete(item.id);
        renderUi(refs);
        focusRow().focus();
        showToast(refs, done, 'success');
      } catch (error) {
        savingAnswers.delete(item.id);
        // Another save may have redrawn the list, so unlock whichever row is showing.
        panel.dataset.version = '';
        renderSavedAnswers(refs);
        focusRow().focus();
        showToast(refs, error.name === 'ConflictError' || !state.savedAnswers.some(entry => entry.id === item.id)
          ? 'Another tab made changes. Copy any edits, then reload.' : failed, 'error');
      }
    };
    const question = document.createElement('strong');
    question.textContent = item.question;

    const show = () => {
      const actions = document.createElement('div');
      actions.className = 'saved-answer-actions';
      if (savedAnswerEdits.has(item.id)) {
        const closeEditor = () => {
          savedAnswerEdits.delete(item.id);
          show();
          focusRow().focus();
        };
        const field = document.createElement('textarea');
        field.rows = 6;
        field.value = savedAnswerEdits.get(item.id);
        field.setAttribute('aria-label', `Saved answer for ${item.question}`);
        const save = makeButton('Save changes', `Save changes to the answer for ${item.question}`, () => {
          const answer = field.value.trim();
          if (answer === item.answer.trim()) return closeEditor();
          change(items => editAnswer(items, item.id, answer), 'Saved answer updated.', 'Could not save your changes. Please try again.');
        });
        const update = () => {
          savedAnswerEdits.set(item.id, field.value);
          const unfinished = hasUnfinishedPrompt(field.value);
          save.disabled = !field.value.trim() || unfinished;
          save.title = unfinished ? 'Replace bracketed prompts before saving.' : '';
        };
        field.addEventListener('input', update);
        update();
        actions.append(save, makeButton('Cancel', `Cancel editing the answer for ${item.question}`, closeEditor));
        row.replaceChildren(question, field, actions);
        return;
      }
      const text = document.createElement('p');
      text.textContent = item.answer;
      row.replaceChildren(question, text);
      for (const message of [
        older.has(item.id) && 'Older version. A newer one is used instead.',
        item.unreviewed && 'Saved as Gemini wrote it. Check the facts before you rely on it.'
      ].filter(Boolean)) {
        const note = document.createElement('p');
        note.className = 'saved-answer-note';
        note.textContent = message;
        row.append(note);
      }
      actions.append(makeButton('Edit', `Edit saved answer for ${item.question}`, () => {
        savedAnswerEdits.set(item.id, item.answer);
        show();
        row.querySelector('textarea').focus();
      }));
      if (item.unreviewed) {
        const checked = makeButton('Mark as checked', `Mark the answer for ${item.question} as checked`, () =>
          change(items => markAnswerChecked(items, item.id), 'Answer marked as checked.', 'Could not update the saved answer.'));
        actions.append(checked);
      }
      const remove = makeButton('Remove answer', `Remove saved answer for ${item.question}`, () => {
        if (!confirm('Remove this answer from future applications? Your draft will stay unchanged.')) return;
        change(items => items.filter(entry => entry.id !== item.id), 'Saved answer removed.', 'Could not remove the saved answer.');
      });
      actions.append(remove);
      row.append(actions);
    };
    show();
    if (savingAnswers.has(item.id)) lock();
    return row;
  }));
}

function renderAnswerFields(draft) {
  const { form, data } = draft;
  draft.saveControls = [];
  const items = data.items || [];
  form.querySelector('.question-results').replaceChildren(...items.map(({ question, answer }, index) => {
    const section = document.createElement('section');
    const label = document.createElement('label');
    const number = document.createElement('span');
    number.className = 'answer-number';
    number.textContent = String(index + 1).padStart(2, '0');
    const heading = document.createElement('span');
    heading.className = 'answer-heading';
    heading.append(number, question);
    const tools = document.createElement('footer');
    const field = document.createElement('textarea');
    field.rows = 3;
    field.value = answer;
    label.append(heading, createAnswerEditor(field, tools));
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'secondary-btn mini-btn';
    copy.textContent = 'Copy Answer';
    const feedback = document.createElement('span');
    feedback.setAttribute('role', 'status');
    field.addEventListener('input', () => {
      feedback.textContent = '';
      const updated = draft.data.items.slice();
      updated[index] = { ...updated[index], answer: field.value };
      updateQuestionDraft(draft, { items: updated, edited: true });
    });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(field.value);
        feedback.textContent = 'Copied';
      } catch {
        field.select();
        feedback.textContent = 'Text selected. Use Copy on your device.';
      }
    });
    tools.append(feedback, copy);
    draft.saveControls.push(attachAnswerSave({
      field, tools, question,
      isSaved: (prompt, text) => isAnswerSaved(state.savedAnswers, { question: prompt, answer: text }),
      save: async (prompt, text) => {
        const { generated } = draft.data.items[index];
        // Drafts from before this was recorded only know whether anything was edited.
        const unreviewed = generated === undefined ? !draft.data.edited
          : normalizedAnswer(text) === normalizedAnswer(generated);
        await saveCompletedAnswer(draft.refs, prompt, text, unreviewed);
        return unreviewed ? 'Saved as Gemini wrote it. Check the facts before you reuse it.' : '';
      }
    }));
    section.append(label, tools);
    return section;
  }));
  form.querySelector('[type=submit]').textContent = items.length ? 'Replace Answers' : 'Generate Answers';
  form.querySelector('[role=status]').textContent = items.length
    ? `${items.length} ${items.length === 1 ? 'answer' : 'answers'} ready to edit.` : '';
  showQuestionSaveStatus(draft);
}

function recoveryPreview(recovery, message) {
  const panel = document.createElement('section');
  const label = document.createElement('label');
  label.textContent = message;
  const preview = document.createElement('textarea');
  preview.readOnly = true;
  preview.rows = 6;
  preview.value = [recovery.input, ...(recovery.items || []).map(item => `${item.question}\n${item.answer}`)].join('\n\n');
  label.append(preview);
  panel.append(label);
  return panel;
}

function showDraftConflict(refs, draft) {
  const { form, recovery } = draft;
  const input = form.querySelector('textarea');
  const submit = form.querySelector('[type=submit]');
  input.readOnly = submit.disabled = true;
  for (const field of form.querySelectorAll('.question-results textarea')) field.readOnly = true;
  const panel = recoveryPreview(recovery, 'Unsaved edits from this tab. Compare them with the saved draft below before choosing which to keep.');
  for (const useLocal of [true, false]) {
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'secondary-btn';
    choice.textContent = useLocal ? 'Restore my edits' : 'Keep saved draft';
    choice.addEventListener('click', () => {
      if (!confirm(useLocal ? 'Replace the saved draft with your edits from this tab?' : 'Discard the unsaved edits from this tab?')) return;
      draft.recovery = null;
      panel.remove();
      input.readOnly = submit.disabled = false;
      if (useLocal) {
        input.value = recovery.input || '';
        updateQuestionDraft(draft, recovery);
      } else {
        try { sessionStorage.removeItem(pendingQuestionKey(draft.id)); } catch { /* Storage may be restricted. */ }
      }
      renderAnswerFields(draft);
      refreshOnboarding(refs);
    });
    panel.append(choice);
  }
  form.prepend(panel);
}

function renderQuestionForm(refs, job) {
  const id = job?.id ?? null;
  if (!questionDrafts.has(id)) questionDrafts.set(id, { id, data: {}, savedVersion: null });
  const draft = questionDrafts.get(id);
  if (!draft.form) {
    const form = refs.questionsTemplate.content.querySelector('form').cloneNode(true);
    draft.form = form;
    draft.refs = refs;
    draft.notice = document.createElement('small');
    draft.notice.className = 'muted';
    draft.notice.setAttribute('aria-live', 'polite');
    form.querySelector('[role=status]').after(draft.notice);
    const input = form.querySelector('textarea');
    input.value = draft.data.input || '';
    input.addEventListener('input', () => {
      const hadQuestions = hasQuestions(draft);
      updateQuestionDraft(draft, { input: input.value });
      if (hasQuestions(draft) !== hadQuestions) refreshOnboarding(refs);
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      draftAnswers(refs, draft);
    });
    renderAnswerFields(draft);
    if (draft.recovery) showDraftConflict(refs, draft);
  }
  const sources = [];
  if (hasResumeDocument()) sources.push('Resume');
  if (hasBaseDocument()) sources.push('Cover letter');
  const samples = state.sampleDocuments.length;
  if (samples) sources.push(`Experience Bank (${samples} file${samples === 1 ? '' : 's'})`);
  if (state.savedAnswers.length) sources.push('Saved answers');
  for (const refresh of draft.saveControls) refresh();
  if (job && ['done', 'partial'].includes(job.status)) sources.push('Tailored documents');
  if (job) sources.push('Job context');
  const list = draft.form.querySelector('.question-sources');
  list.replaceChildren(...sources.map(text => {
    const item = document.createElement('span');
    item.textContent = text;
    return item;
  }));
  if (!sources.length) list.textContent = 'Add a resume, cover letter or Experience Bank file.';
  if (refs.questionsPanel.lastElementChild !== draft.form) {
    refs.questionsPanel.replaceChildren(draft.form);
    for (const [key, data] of detachedEdits) {
      const panel = recoveryPreview(data, 'The original draft is no longer available. Copy any unsaved edits below before closing this tab.');
      const discard = document.createElement('button');
      discard.type = 'button';
      discard.textContent = 'Discard recovery copy';
      discard.addEventListener('click', () => {
        if (!confirm('Discard these unsaved edits?')) return;
        detachedEdits.delete(key);
        sessionStorage.removeItem(key);
        panel.remove();
      });
      panel.append(discard);
      refs.questionsPanel.prepend(panel);
    }
  }
}

async function draftAnswers(refs, draft) {
  const { form, id } = draft;
  const input = form.querySelector('textarea');
  const button = form.querySelector('[type=submit]');
  const status = form.querySelector('[role=status]');
  const results = form.querySelector('.question-results');
  const questions = input.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (draft.recovery || button.disabled || !sessionReady) return;
  if (pendingDocumentMutations || draft.moving) {
    status.textContent = 'Wait for the current document or job change to finish.';
    return;
  }
  if (generatingJobs.has(id)) {
    status.textContent = 'This job is being tailored. Generate answers when it finishes, so they can use the new documents.';
    return;
  }
  if (!questions.length) {
    status.textContent = 'Enter a question first.';
    return;
  }
  const keyError = getApiKeyError(refs);
  if (keyError) {
    status.textContent = keyError;
    openSettingsModal(refs);
    return;
  }
  if (draft.data.edited && !confirm('Replace your edited answers? Your edits will be lost if generation succeeds.')) return;
  const apiKey = refs.apiKeyInput.value.trim();
  const promptSettings = { ...state.promptSettings };
  const job = getSelectedJob();
  const questionSources = [BASE_SOURCE_KEY, RESUME_SOURCE_KEY];
  if (job) questionSources.push(job.storage.resultKey, job.storage.resumeResultKey);
  const readSources = () => readQuestionSources(state, id, questionSources, SESSION_STATE_KEY, () => sessionRevision);
  let usedMaterial = [];
  const ensureCurrent = snapshot => {
    // Additions to the Experience Bank are fine. Removing an item withdraws material this draft may use.
    const bankIds = new Set([...state.sampleDocuments, ...state.savedAnswers].map(item => item.id));
    const materialRemoved = usedMaterial.some(item => !bankIds.has(item.id));
    if (draft.moving || questionDrafts.get(id) !== draft || materialRemoved ||
        questionContext(state, id, snapshot.documents) !== snapshot.context) {
      throw new Error('Documents or job details changed. Generate answers again with the latest information.');
    }
  };
  // Let an open document change finish, then judge what it changed. The check and the
  // operation share one place in the session queue, so this tab cannot write between them.
  const withCurrentSources = async (snapshot, operation) => {
    for (;;) {
      while (pendingDocumentMutations) await documentMutation;
      const result = await queueSessionWrite(async () => {
        if (pendingDocumentMutations) return null;
        const latest = await readSources();
        if (pendingDocumentMutations) return null;
        ensureCurrent(snapshot);
        if (latest.context !== snapshot.context) throw new Error('Documents changed. Generate answers again with the latest information.');
        return { value: await operation(latest.checks) };
      });
      if (result) return result.value;
    }
  };
  draftingAnswers.add(id);
  button.disabled = input.readOnly = true;
  results.inert = true;
  status.textContent = 'Drafting answers…';
  try {
    const snapshot = await queueSessionWrite(readSources);
    usedMaterial = [...state.sampleDocuments, ...state.savedAnswers];
    const { sampleLettersText, savedAnswers } = sampleSearch(state.sampleDocuments, state.savedAnswers)(questions);
    const [baseLetterText, resumeText, currentCoverLetter, currentResume] = await Promise.all(questionSources.map(async source => {
      const blob = snapshot.documents[source].blob;
      return blob ? getContextText((await tailoringSources.prepare(source, blob)).paragraphs) : '';
    }));
    await withCurrentSources(snapshot, checks =>
      state.store.atomicUpdate({ checks: [...checks, questionCheck(id, draft.data)] }));
    const answers = await generateApplicationAnswers({
      questions, job, apiKey, promptSettings, baseLetterText, resumeText, sampleLettersText,
      currentCoverLetter, currentResume, savedAnswers
    });
    const items = answers.map((answer, index) => ({ question: questions[index], answer, generated: answer }));
    const changes = { input: input.value, items, edited: false };
    const data = await withCurrentSources(snapshot, async checks => {
      const write = saveQuestionDraft(state.store, id, draft.data, changes, checks);
      try { await write.saved; }
      catch (error) {
        if (error.name === 'ConflictError') throw error;
        return null;
      }
      return write.data;
    });
    if (!data) {
      // Storage failed, but the answers are still good. Show them as an unsaved draft and try once more.
      updateQuestionDraft(draft, changes);
      renderAnswerFields(draft);
      draft.notice.textContent = 'Saving…';
      refreshOnboarding(refs);
      return;
    }
    draft.data = data;
    draft.savedVersion = data.version;
    draft.unsaved = false;
    // An earlier failed save may have left a recovery copy that this replaces.
    try { sessionStorage.removeItem(pendingQuestionKey(id)); } catch { /* Storage may be restricted. */ }
    renderAnswerFields(draft);
    refreshOnboarding(refs);
  } catch (error) {
    status.textContent = error.name === 'ConflictError'
      ? 'Your documents or draft changed. Copy any unsaved edits and reload before trying again.'
      : error.message || 'Unable to draft answers. Try again.';
  } finally {
    draftingAnswers.delete(id);
    results.inert = button.disabled = input.readOnly = false;
  }
}

function renderUi(refs) {
  const selectedJob = getSelectedJob();
  const canPreviewResume = hasResumeDocument() || Boolean(selectedJob?.resumeOperationCount > 0);
  if (state.previewType === 'resume' && !canPreviewResume) {
    state.previewType = 'coverLetter';
  }

  renderJobList(refs, state.jobs, state.selectedJobId);
  const questions = state.previewType === 'questions';
  if (sessionReady) {
    try {
      if (questions) sessionStorage.setItem(questionSelectionKey(), JSON.stringify(selectedJob?.id ?? null));
      else sessionStorage.removeItem(questionSelectionKey());
    } catch { /* Selection is optional. Drafts are saved separately. */ }
  }
  const sourceCount = Number(hasBaseDocument()) + Number(hasResumeDocument()) + state.sampleDocuments.length + state.savedAnswers.length;
  renderSelectedJob(refs, selectedJob, { nameEdits: state.jobNameEdits.get(selectedJob?.id), questions, sourceCount });
  refs.questionSetupBtn.textContent = sourceCount ? `Sources (${sourceCount}) and jobs` : 'Upload documents or add a job';
  setPreviewModeChip(refs, selectedJob);
  setPreviewTypeButtons(refs, state.previewType);
  for (const id of questionDrafts.keys()) {
    if (id !== null && !state.jobs.some(job => job.id === id)) {
      questionDrafts.delete(id);
      try { sessionStorage.removeItem(pendingQuestionKey(id)); } catch { /* Storage may be restricted. */ }
    }
  }
  for (const id of state.jobNameEdits.keys()) {
    if (!state.jobs.some(job => job.id === id)) state.jobNameEdits.delete(id);
  }
  if (state.previewType === 'questions') renderQuestionForm(refs, selectedJob);

  renderFileChip(refs.baseFileMeta, state.baseDocument.fileName
    ? `Base: ${state.baseDocument.fileName}${state.baseDocument.unreadable ? UNREADABLE_NOTE : ''}`
    : 'No base letter uploaded.', Boolean(state.baseDocument.fileName));

  renderFileChip(refs.resumeFileMeta, state.resumeDocument.fileName
    ? `Resume: ${state.resumeDocument.fileName}${state.resumeDocument.unreadable ? UNREADABLE_NOTE : ''}`
    : 'No resume uploaded.', Boolean(state.resumeDocument.fileName));

  renderBankFiles(refs);

  // Uploaded files render as mint chips; their dropzones relax to solid cards.
  refs.baseFileMeta.classList.toggle('has-file', Boolean(state.baseDocument.fileName));
  refs.resumeFileMeta.classList.toggle('has-file', Boolean(state.resumeDocument.fileName));
  refs.samplesFileMeta.classList.toggle('has-file', state.sampleDocuments.length > 0);
  refs.baseDropZone.classList.toggle('has-file', Boolean(state.baseDocument.fileName));
  refs.resumeDropZone.classList.toggle('has-file', Boolean(state.resumeDocument.fileName));
  refs.samplesDropZone.classList.toggle('has-file', state.sampleDocuments.length > 0);
  renderSavedAnswers(refs);

  refreshMascotDock();

  refs.previewResumeBtn.disabled = !canPreviewResume;

  refreshControls(refs);
  refreshOnboarding(refs);
}

function getFileFromBlob(blob, fileName) {
  return {
    name: fileName,
    async arrayBuffer() {
      return blob.arrayBuffer();
    }
  };
}

async function loadParagraphsFromBlob(blob, fileName) {
  const source = getFileFromBlob(blob, fileName || 'document.docx');
  const parsed = await ingestDocxFile(source);
  return parsed.paragraphs;
}

function createSessionSnapshot(current) {
  return {
    baseDocument: {
      fileName: String(current.baseDocument.fileName || '').trim()
    },
    resumeDocument: {
      fileName: String(current.resumeDocument.fileName || '').trim()
    },
    sampleDocuments: current.sampleDocuments.map(sample => ({
      id: String(sample.id || ''),
      fileName: String(sample.fileName || '').trim(),
      storageKey: String(sample.storageKey || buildSampleSourceKey(sample.id))
    })),
    jobs: current.jobs.map(job => ({
      id: String(job.id || ''),
      company: String(job.company || '').trim(),
      role: String(job.role || '').trim(),
      description: String(job.description || '').trim(),
      // A snapshot taken by another action mid-rerun still describes the saved output.
      status: String(['preparing', 'tailoring', 'applying'].includes(job.status)
        ? job.runtime?.previousStatus || job.status : job.status || 'queued').trim(),
      generatedMode: String(job.generatedMode || 'track').trim() === 'direct' ? 'direct' : 'track',
      hasAcceptBackup: {
        coverLetter: Boolean(job?.hasAcceptBackup?.coverLetter),
        resume: Boolean(job?.hasAcceptBackup?.resume)
      },
      recommendation: String(job.recommendation || '').trim(),
      coverLetterOperationCount: Number(job.coverLetterOperationCount || 0),
      resumeOperationCount: Number(job.resumeOperationCount || 0),
      operationCount: Number(job.operationCount || 0),
      failedOperationCount: Number(job.failedOperationCount || 0),
      failedOperations: Array.isArray(job.failedOperations) ? job.failedOperations.map(String) : [],
      applyWarnings: Array.isArray(job.applyWarnings) ? job.applyWarnings.map(String) : [],
      validationError: String(job.validationError || ''),
      lastAttemptError: String(job.lastAttemptError || ''),
      storage: {
        resultKey: String(job?.storage?.resultKey || ''),
        resumeResultKey: String(job?.storage?.resumeResultKey || ''),
        detailsKey: String(job?.storage?.detailsKey || '')
      }
    })),
    selectedJobId: current.selectedJobId ? String(current.selectedJobId) : '',
    previewType: current.previewType === 'resume' ? 'resume' : 'coverLetter'
  };
}

// Session writes run one at a time, each starting from the last committed state.
function queueSessionWrite(operation) {
  const write = sessionWriteQueue.then(operation);
  sessionWriteQueue = write.catch(() => {});
  return write;
}

async function persistSessionState({ changes = {}, jobUpdates = [], checks = [], blobs = [], json = [], remove = [], increment = [], clear = false, changeAnswers } = {}) {
  if (!state.store) return;
  // Until restore finishes, a snapshot would omit files that are still loading.
  if (!sessionReady && !clear) throw new Error('Your saved applications haven’t finished loading. Wait a moment, or reload this page.');
  return queueSessionWrite(async () => {
    if (typeof changes === 'function') changes = changes(state);
    // Apply rapid saves against the last committed set, not a stale click-time copy.
    if (changeAnswers) {
      const savedAnswers = changeAnswers(state.savedAnswers);
      if (savedAnswers === state.savedAnswers) return;
      changes = { ...changes, savedAnswers };
      json = [...json, [SAVED_ANSWERS_KEY, savedAnswers]];
    }
    const current = { ...state, ...changes };
    // Each update returns only the fields it owns, based on the job as it is now.
    const updatedFields = new Map();
    for (const { id, change } of jobUpdates) {
      const job = current.jobs.find(item => item.id === id);
      if (job) updatedFields.set(job, change(job));
    }
    current.jobs = current.jobs.map(job => updatedFields.has(job) ? { ...job, ...updatedFields.get(job) } : job);
    const snapshot = createSessionSnapshot(current);
    snapshot.revision = crypto.randomUUID();
    await state.store.atomicUpdate({
      // Clearing must still work when the saved session could not be read.
      checks: startupFailed ? checks : [{ key: SESSION_STATE_KEY, field: 'revision', expected: sessionRevision }, ...checks],
      blobs, json: [...json, [SESSION_STATE_KEY, snapshot]], remove, increment, clear
    });
    sessionRevision = snapshot.revision;
    Object.assign(state, changes);
    for (const [job, fields] of updatedFields) Object.assign(job, fields);
  });
}

async function restoreSessionState() {
  if (!state.store) return { restored: false };

  let snapshot = null;
  try {
    snapshot = await state.store.getJson(SESSION_STATE_KEY);
  } catch (error) {
    console.warn('[Application Station] Failed to read persisted session state:', error?.message || String(error));
    throw error;
  }

  if (!snapshot || typeof snapshot !== 'object') {
    return { restored: false };
  }
  sessionRevision = snapshot.revision ?? null;

  state.jobs = (Array.isArray(snapshot.jobs) ? snapshot.jobs : []).map(normalizePersistedJob);
  const restored = await state.store.readRecords({
    blobs: [
      BASE_SOURCE_KEY, RESUME_SOURCE_KEY,
      ...(Array.isArray(snapshot.sampleDocuments) ? snapshot.sampleDocuments : [])
        .map(sample => sample.storageKey || buildSampleSourceKey(sample.id)),
      ...state.jobs.flatMap(job => [job.storage.resultKey, job.storage.resumeResultKey,
        getAcceptBackupKey(job.storage.resultKey), getAcceptBackupKey(job.storage.resumeResultKey)])
    ],
    json: [SESSION_STATE_KEY, SAVED_ANSWERS_KEY, ...(Array.isArray(snapshot.sampleDocuments) ? snapshot.sampleDocuments : []).map(
      sample => sampleTextKey(sample.storageKey || buildSampleSourceKey(sample.id))
    )]
  });
  if ((restored.json[SESSION_STATE_KEY]?.revision ?? null) !== sessionRevision) {
    throw new Error('Saved applications changed while loading. Reload this page.');
  }
  for (const job of state.jobs) {
    job.hasAcceptBackup.coverLetter = Boolean(restored.blobs[getAcceptBackupKey(job.storage.resultKey)]);
    job.hasAcceptBackup.resume = Boolean(restored.blobs[getAcceptBackupKey(job.storage.resumeResultKey)]);
    if (['done', 'partial'].includes(job.status) && !restored.blobs[job.storage.resultKey]) {
      job.status = 'failed';
      job.lastAttemptError = 'The saved cover letter is missing. Generate this application again.';
    }
  }
  state.selectedJobId = String(snapshot.selectedJobId || '').trim() || null;
  state.previewType = snapshot.previewType === 'resume' ? 'resume' : 'coverLetter';

  const baseFileName = String(snapshot?.baseDocument?.fileName || '').trim();
  const baseBlob = restored.blobs[BASE_SOURCE_KEY];
  if (baseBlob) {
    try {
      state.baseDocument.fileName = baseFileName || 'base-cover-letter.docx';
      state.baseDocument.paragraphs = await loadParagraphsFromBlob(baseBlob, state.baseDocument.fileName);
    } catch (error) {
      console.warn('[Application Station] Failed to restore base cover letter:', error?.message || String(error));
      // The file is still stored. Keep its name so a later save cannot lose it.
      state.baseDocument.paragraphs = [];
      state.baseDocument.unreadable = true;
    }
  }

  const resumeFileName = String(snapshot?.resumeDocument?.fileName || '').trim();
  const resumeBlob = restored.blobs[RESUME_SOURCE_KEY];
  if (resumeBlob) {
    try {
      state.resumeDocument.fileName = resumeFileName || 'resume.docx';
      state.resumeDocument.paragraphs = await loadParagraphsFromBlob(resumeBlob, state.resumeDocument.fileName);
    } catch (error) {
      console.warn('[Application Station] Failed to restore resume:', error?.message || String(error));
      // The file is still stored. Keep its name so a later save cannot lose it.
      state.resumeDocument.paragraphs = [];
      state.resumeDocument.unreadable = true;
    }
  }

  state.savedAnswers = restored.json[SAVED_ANSWERS_KEY] || [];
  state.sampleDocuments = [];
  for (const rawSample of Array.isArray(snapshot.sampleDocuments) ? snapshot.sampleDocuments : []) {
    const sampleId = String(rawSample?.id || createJobId());
    const fileName = String(rawSample?.fileName || '').trim() || 'sample.docx';
    const storageKey = String(rawSample?.storageKey || buildSampleSourceKey(sampleId));
    const sampleBlob = restored.blobs[storageKey];
    if (!sampleBlob) continue;

    const sample = { id: sampleId, fileName, storageKey, text: '' };
    try {
      sample.text = restored.json[sampleTextKey(storageKey)] ?? await readBankText(sampleBlob, fileName, loadParagraphsFromBlob);
    } catch (error) {
      console.warn('[Application Station] Failed to restore Experience Bank file:', error?.message || String(error));
      sample.unreadable = true;
    }
    state.sampleDocuments.push(sample);
  }

  if (!state.jobs.some(job => job.id === state.selectedJobId)) {
    state.selectedJobId = state.jobs[0]?.id || null;
  }

  return {
    restored: Boolean(
      state.baseDocument.fileName
      || state.resumeDocument.fileName
      || state.sampleDocuments.length > 0
      || state.savedAnswers.length > 0
      || state.jobs.length > 0
    ),
    jobCount: state.jobs.length,
    unreadable: [state.baseDocument, state.resumeDocument, ...state.sampleDocuments].some(item => item.unreadable)
  };
}

function createPreviewSkeletonPlaceholder() {
  const shell = document.createElement('div');
  shell.className = 'preview-skeleton-shell';

  const page = document.createElement('div');
  page.className = 'preview-skeleton-page';

  const topRule = document.createElement('div');
  topRule.className = 'preview-skeleton-rule';
  page.appendChild(topRule);

  const groups = [
    [82, 58, 92, 90, 76],
    [88, 94, 78, 83],
    [91, 73, 86, 80, 62],
    [44, 68, 59]
  ];

  for (const widths of groups) {
    const group = document.createElement('div');
    group.className = 'preview-skeleton-group';
    for (const width of widths) {
      const line = document.createElement('span');
      line.className = 'preview-skeleton-line';
      line.style.setProperty('--line-width', `${width}%`);
      group.appendChild(line);
    }
    page.appendChild(group);
  }

  const signatureBlock = document.createElement('div');
  signatureBlock.className = 'preview-skeleton-signature';
  page.appendChild(signatureBlock);

  shell.appendChild(page);
  return shell;
}

function createPreviewEmptyState(refs, isResumePreview) {
  const empty = document.createElement('div');
  empty.className = 'preview-empty-state';

  // Quill greets center stage until the first document arrives.
  const mascotEl = document.createElement('div');
  mascotEl.className = 'as-mascot preview-empty-mascot';
  mascotEl.dataset.mood = 'hello';
  mascotEl.setAttribute('aria-hidden', 'true');

  const heading = document.createElement('p');
  heading.className = 'preview-empty-title';
  heading.textContent = isResumePreview
    ? 'Add your resume'
    : 'Start with one great letter.';

  const text = document.createElement('p');
  text.textContent = isResumePreview
    ? 'Upload your resume to see it here'
    : "Upload the cover letter you're proud of — Quill tailors it to every job you add.";

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Choose .docx…';
  button.addEventListener('click', () => {
    if (isResumePreview) refs.resumeFileInput.click();
    else refs.baseFileInput.click();
  });

  empty.append(mascotEl, heading, text, button);
  if (typeof globalThis.asMountMascots === 'function') globalThis.asMountMascots(empty);
  return empty;
}

// The document is already saved when a change or run redraws it. The standard preview
// may have to download its library, so do not keep the app locked for that.
async function renderSelectedPreview(refs) {
  const drawing = drawSelectedPreview(refs);
  if (usesWordcraftPreview || !(state.isRunning || pendingDocumentMutations)) return drawing;
  drawing.catch(error => console.warn('[Preview]', error));
}

// The editor keeps its document open when it cannot let go of it, for example because
// the last edits could not be saved. Show that document again instead of hiding it.
async function returnToOpenDocument(refs, editorModule, error) {
  const active = editorModule?.getActiveWordcraftBinding(refs.previewHost);
  if (!active) return false;
  state.selectedJobId = state.jobs.some(job => job.id === active.jobId) ? active.jobId : null;
  state.previewType = active.previewType;
  renderUi(refs);
  setPreviewStatus(refs, `Couldn’t switch documents. Your edits remain open: ${error?.message || String(error)}`, 'error');
  await persistSessionState();
  return true;
}

async function drawSelectedPreview(refs) {
  const previewVersion = ++selectedPreviewVersion;
  const selectedJob = getSelectedJob();
  const previewType = state.previewType;
  if (previewType === 'questions') {
    if (usesWordcraftPreview && wordcraftPreviewModule) {
      const isCurrent = () => previewVersion === selectedPreviewVersion;
      await queueWordcraftPreview(async () => {
        let editorModule;
        try {
          editorModule = await wordcraftPreviewModule;
          await editorModule.clearWordcraftPreview(refs.previewHost, isCurrent);
        } catch (error) {
          if (!isCurrent()) return;
          console.warn('[WordCraft close]', error);
          await returnToOpenDocument(refs, editorModule, error);
        }
      });
    }
    return;
  }
  const isResumePreview = previewType === 'resume';
  const label = isResumePreview ? 'resume' : 'cover letter';
  const resultKey = isResumePreview ? selectedJob?.storage.resumeResultKey : selectedJob?.storage.resultKey;
  const sourceKey = isResumePreview ? RESUME_SOURCE_KEY : BASE_SOURCE_KEY;
  const isCurrent = () => previewVersion === selectedPreviewVersion;
  const host = refs.previewHost;
  const report = message => {
    if (isCurrent()) setPreviewStatus(refs, message, 'info');
  };

  try {
    const resultBlob = resultKey ? await state.store.getBlob(resultKey) : null;
    const key = resultBlob ? resultKey : sourceKey;
    const blob = resultBlob || await state.store.getBlob(sourceKey);
    if (!isCurrent()) return;

    const renderStandard = async () => {
      const staging = document.createElement('div');
      const effectiveBlob = await readDraftBlob(state.store, key, blob);
      if (!isCurrent()) return;
      await renderPreviewFromBlob(effectiveBlob, staging, report);
      if (isCurrent()) host.replaceChildren(...staging.childNodes);
    };
    const render = async () => {
      if (!isCurrent()) return;
      host.classList.remove('preview-host-skeleton');
      if (usesWordcraftPreview) {
        let editorModule;
        try {
          editorModule = await getWordcraftModule();
          if (!isCurrent()) return;
          if (blob) {
            await editorModule.renderWordcraftPreview(blob, host, report, {
              store: state.store, key, filename: isResumePreview ? 'resume.docx' : 'cover-letter.docx',
              jobId: selectedJob?.id || null, previewType, requireStoredSource: true
            }, { isCurrent, canEdit: () => !state.isRunning && pendingDocumentMutations === 0 });
            if (isCurrent()) editorModule.setWordcraftEditingEnabled(host, !state.isRunning && pendingDocumentMutations === 0);
          } else {
            await editorModule.clearWordcraftPreview(host, isCurrent);
          }
        } catch (error) {
          if (!isCurrent()) return;
          if (await returnToOpenDocument(refs, editorModule, error)) return;
          await editorModule?.clearWordcraftPreview(host, isCurrent);
          if (!isCurrent()) return;
          applyDocumentEditingMode(false);
          const toggle = document.getElementById('documentEditingToggle');
          if (toggle) toggle.checked = false;
          try { localStorage.setItem(editingPreferenceKey(), 'false'); } catch { /* Keep the fallback for this tab. */ }
          console.warn('[WordCraft startup]', error);
          if (!blob) throw error;
          await renderStandard();
          if (isCurrent()) {
            setPreviewStatus(refs, 'Editing couldn’t start. Your document is available in standard preview. Try enabling editing again in Settings.', 'error');
          }
          return false;
        }
      } else if (blob) {
        await renderStandard();
      }
      if (!isCurrent()) return;
      if (!blob) {
        host.replaceChildren(createPreviewEmptyState(refs, isResumePreview));
        setPreviewStatus(refs, isResumePreview ? 'Upload a resume to preview resume edits.' : 'Upload a base cover letter to preview.', 'info');
        return;
      }
      const value = resultBlob ? (isResumePreview ? selectedJob.resumeOperationCount : selectedJob.coverLetterOperationCount) : 0;
      const count = Math.max(0, Number.parseInt(String(value), 10) || 0);
      const operations = selectedJob ? ` ${count} operation${count === 1 ? '' : 's'} made.` : '';
      setPreviewStatus(refs, `Showing ${resultBlob ? 'tailored' : 'base'} ${label} preview.${operations}`, 'success');
    };
    return await (usesWordcraftPreview ? queueWordcraftPreview(render) : render());
  } catch (error) {
    if (!isCurrent()) return;
    host.classList.remove('preview-host-skeleton');
    if (!usesWordcraftPreview) host.replaceChildren();
    setPreviewStatus(refs, `Preview unavailable: ${error?.message || String(error)}`, 'error');
    return false;
  }
}

async function saveSelectedJobMetadata(refs) {
  const selectedJob = getSelectedJob();
  if (!selectedJob) return;
  // Generation can fill in a blank name while this form is open. Save only what the user changed.
  const names = {};
  for (const [name, input] of [['company', refs.editJobCompanyInput], ['role', refs.editJobRoleInput]]) {
    if (input.value !== input.defaultValue) names[name] = input.value.trim();
  }
  await persistSessionState({ jobUpdates: [{ id: selectedJob.id, change: () => names }] });
  state.jobNameEdits.delete(selectedJob.id);
  renderUi(refs);
}

function cancelSelectedJobMetadataEdit(refs) {
  state.jobNameEdits.delete(getSelectedJob()?.id);
  renderUi(refs);
}

async function clearAllData() {
  const bank = startupFailed
    ? '\n\nYour saved data couldn’t be loaded. This also deletes your Experience Bank.'
    : state.sampleDocuments.length || state.savedAnswers.length
    ? `\n\nThis also deletes your Experience Bank: ${describeSamples(state.sampleDocuments.length, state.savedAnswers.length)}. To keep it, cancel and choose Export backup first.`
    : '';
  if (!confirm(`Clear all saved documents, jobs, settings, and API key from this browser?${bank}`)) return;
  const empty = createAppState();
  await persistSessionState({
    clear: true,
    changes: {
      jobs: [], selectedJobId: null, previewType: 'coverLetter', sampleDocuments: [], savedAnswers: [],
      baseDocument: empty.baseDocument, resumeDocument: empty.resumeDocument
    },
    increment: [BASE_SOURCE_KEY, RESUME_SOURCE_KEY, ...state.jobs.flatMap(job => [
      job.storage.resultKey, job.storage.resumeResultKey
    ])].map(key => `${draftKeyFor(key)}:source-version`)
  });
  // Everything was just cleared on purpose, so nothing is left to warn about.
  savedAnswerEdits.clear();
  window.removeEventListener('beforeunload', warnBeforeLeaving);
  apiValidationRequest += 1;
  state.isValidatingApiKey = false;
  const testStore = document.documentElement.dataset.documentStore;
  for (const key of testStore ? [editingPreferenceKey()] : [...Object.values(STORAGE_KEYS), DOCUMENT_EDITING_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage errors.
    }
  }
  state.store?.close?.();
  try {
    sessionStorage.removeItem(questionSelectionKey());
    for (const key of pendingQuestionKeys()) sessionStorage.removeItem(key);
  } catch { /* Storage may be restricted. */ }
  location.reload();
}

async function setBaseFile(refs, file) {
  if (!file) return;

  const docxFiles = filterDocxFiles([file]);
  if (docxFiles.length === 0) {
    setStatusBanner(refs, 'Base document must be a .docx file.', 'error');
    return;
  }

  const picked = docxFiles[0];
  const checks = await documentChecks(state.store, [BASE_SOURCE_KEY]);
  const parsed = await ingestDocxFile(picked);
  if (!await flushEditorBeforeAction(refs)) return;
  const baseDocument = { fileName: picked.name, paragraphs: parsed.paragraphs };
  await persistSessionState({
    changes: { baseDocument }, checks, blobs: [[BASE_SOURCE_KEY, picked]],
    remove: [draftKeyFor(BASE_SOURCE_KEY)],
    increment: [`${draftKeyFor(BASE_SOURCE_KEY)}:source-version`]
  });

  setStatusBanner(refs, `Loaded base cover letter: ${picked.name}`, 'success');
  warnIfDocumentWillBeTruncated(refs, parsed.fullText || getContextText(parsed.paragraphs), MAX_BASE_LETTER_CHARS);
  renderUi(refs);
  setMascotMood('excited', 'Great letter! Now paste a job description.');
  await renderSelectedPreview(refs);
}

async function setResumeFile(refs, file) {
  if (!file) return;

  const docxFiles = filterDocxFiles([file]);
  if (docxFiles.length === 0) {
    setStatusBanner(refs, 'Resume must be a .docx file.', 'error');
    return;
  }

  const picked = docxFiles[0];
  const checks = await documentChecks(state.store, [RESUME_SOURCE_KEY]);
  const paragraphs = await loadParagraphsFromBlob(picked, picked.name);
  if (!await flushEditorBeforeAction(refs)) return;
  const resumeDocument = { fileName: picked.name, paragraphs };
  await persistSessionState({
    changes: { resumeDocument }, checks, blobs: [[RESUME_SOURCE_KEY, picked]],
    remove: [draftKeyFor(RESUME_SOURCE_KEY)],
    increment: [`${draftKeyFor(RESUME_SOURCE_KEY)}:source-version`]
  });

  setStatusBanner(refs, `Loaded resume source: ${picked.name}`, 'success');
  warnIfDocumentWillBeTruncated(refs, getContextText(paragraphs), MAX_CONTEXT_CHARS);
  renderUi(refs);
  setMascotMood('excited', 'Resume in — more real experience to draw from!');
  await renderSelectedPreview(refs);
}

function listSkipped(skipped) {
  const named = skipped.slice(0, 3).map(({ fileName, reason }) => `“${fileName}” (${reason})`).join(', ');
  return skipped.length > 3 ? `${named} and ${skipped.length - 3} more` : named;
}

async function addSampleFiles(refs, files) {
  const samples = [];
  const blobs = [];
  const skipped = [];
  showToast(refs, files.length === 1 ? 'Reading file…' : `Reading ${files.length} files…`, 'info', 60000);
  const stored = await state.store.readRecords({ blobs: state.sampleDocuments.map(item => item.storageKey), json: [] });
  const known = Object.values(stored.blobs).filter(Boolean);
  for (const file of files) {
    try {
      // Only files of the same size can match, so most are never read.
      const candidates = known.filter(blob => blob.size === file.size);
      if (candidates.length) {
        const hash = await fingerprintBlob(file);
        for (const blob of candidates) {
          if (await fingerprintBlob(blob) === hash) throw new Error('already in your bank');
        }
      }
      const text = await readBankText(file, file.name, loadParagraphsFromBlob);
      const id = createJobId();
      const storageKey = buildSampleSourceKey(id);
      blobs.push([storageKey, file]);
      samples.push({ id, fileName: file.name, storageKey, text });
      known.push(file);
    } catch (error) {
      skipped.push({ fileName: file.name, reason: error.message });
    }
  }
  const skippedNote = skipped.length ? `Skipped ${listSkipped(skipped)}.` : '';
  if (!samples.length) {
    const repeats = skipped.every(item => item.reason === 'already in your bank');
    setStatusBanner(refs, `Nothing was added. ${skippedNote}`, repeats ? 'warn' : 'error');
    return;
  }
  const sampleDocuments = [...state.sampleDocuments, ...samples];
  await persistSessionState({
    changes: { sampleDocuments }, blobs,
    json: samples.map(sample => [sampleTextKey(sample.storageKey), sample.text])
  });

  protectBankStorage();
  setStatusBanner(refs, `Added ${samples.length} file${samples.length === 1 ? '' : 's'} to your Experience Bank. ${skippedNote}`.trim(), skipped.length ? 'warn' : 'success');
  renderUi(refs);
  setMascotMood('happy', 'I’ll look here for relevant examples.');
}

function describeSamples(letters, answers) {
  return `${letters} file${letters === 1 ? '' : 's'} and ${answers} saved answer${answers === 1 ? '' : 's'}`;
}

async function transferSamples(refs, file = null) {
  const status = refs.sampleBackupStatus;
  status.setAttribute('aria-busy', 'true');
  status.textContent = file ? 'Checking backup…' : 'Preparing backup…';
  refreshControls(refs);
  try {
    await sessionWriteQueue;
    const samples = state.sampleDocuments;
    const answers = state.savedAnswers;
    const revision = sessionRevision;
    const { blobs, json } = await state.store.readRecords({
      blobs: samples.map(item => item.storageKey), json: [SESSION_STATE_KEY]
    });
    if ((json[SESSION_STATE_KEY]?.revision ?? null) !== revision) {
      throw new Error('Another tab changed your Experience Bank. Reload this page and try again.');
    }
    const originals = samples.map(item => ({ fileName: item.fileName, blob: blobs[item.storageKey] }));
    if (!file) {
      const backup = await exportSamples(originals, answers);
      downloadBlob(backup, `experience-bank-${new Date().toLocaleDateString('en-CA')}.json`);
      status.textContent = `Exported ${describeSamples(samples.length, answers.length)}.`;
      return;
    }
    const imported = await readSampleBackup(file, originals, answers, (blob, name) =>
      readBankText(blob, name, loadParagraphsFromBlob));
    const unreadable = imported.unreadable.length
      ? ` Skipped ${listSkipped(imported.unreadable)}.` : '';
    if (!imported.letters.length && !imported.answers.length) {
      status.textContent = unreadable ? `Nothing was added.${unreadable}`
        : imported.skipped ? 'All items are already saved. Nothing changed.' : 'This backup is empty.';
      return;
    }
    const additions = imported.letters.map(({ fileName, text }) => {
      const id = createJobId();
      return { id, fileName, storageKey: buildSampleSourceKey(id), text };
    });
    // Commit the validated files and search text together.
    await persistSessionState({
      changes: { sampleDocuments: [...samples, ...additions] },
      blobs: additions.map((item, i) => [item.storageKey, imported.letters[i].blob]),
      json: additions.map(item => [sampleTextKey(item.storageKey), item.text]),
      changeAnswers: imported.answers.length
        // Undated answers rank by position, so list imported ones before this browser's own.
        ? existing => [...imported.answers.map(item => ({ ...item, id: createJobId() })), ...existing]
        : undefined
    });
    protectBankStorage();
    renderUi(refs);
    status.textContent = `Added ${describeSamples(additions.length, imported.answers.length)}.`;
    if (imported.skipped) status.textContent += ` Skipped ${imported.skipped} duplicate${imported.skipped === 1 ? '' : 's'}.`;
    status.textContent += unreadable;
    if (!state.store.isPersistent) status.textContent += ' Browser storage is unavailable. These items will only last until reload.';
  } catch (error) {
    status.textContent = error.name === 'ConflictError'
      ? 'Another tab made changes. Reload and try again.'
      : `${file ? 'Import' : 'Export'} failed. ${error.message}`;
  } finally {
    status.removeAttribute('aria-busy');
    refreshControls(refs);
  }
}

// Long file names are cut off with an ellipsis; the full text shows on hover.
function renderFileChip(element, text, hasFile) {
  if (!hasFile) {
    element.textContent = text;
    element.removeAttribute('title');
    return;
  }
  if (element.title === text && element.firstElementChild) return;
  const label = document.createElement('span');
  label.className = 'meta-line-text';
  label.textContent = text;
  element.replaceChildren(label);
  element.title = text;
}

function renderBankFiles(refs) {
  const files = state.sampleDocuments;
  const panel = refs.bankFiles;
  const version = files.map(file => `${file.id}${file.unreadable ? '!' : ''}`).join(',');
  if (panel.dataset.version === version) return;
  panel.dataset.version = version;
  panel.hidden = !files.length;
  refs.samplesFileMeta.textContent = files.length
    ? `${files.length} file${files.length === 1 ? '' : 's'} uploaded.` : 'No files uploaded.';
  const list = panel.querySelector('ul');
  list.replaceChildren(...files.map(file => {
    const row = document.createElement('li');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary-btn mini-btn';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${file.fileName}`);
    remove.addEventListener('click', () => runDocumentMutation(refs, () => removeBankFiles(refs, file)));
    row.append(`${file.fileName}${file.unreadable ? UNREADABLE_NOTE : ''}`, remove);
    return row;
  }));
}

async function removeBankFiles(refs, file) {
  const targets = file ? [file] : state.sampleDocuments;
  if (!targets.length) return;
  const message = file ? `Remove “${file.fileName}” from your Experience Bank?`
    : 'Clear all uploaded Experience Bank files? Saved answers will stay in your bank.';
  if (!confirm(message)) return;
  const remove = targets.flatMap(sample => [sample.storageKey, sampleTextKey(sample.storageKey)]);
  const sampleDocuments = file ? state.sampleDocuments.filter(item => item !== file) : [];
  await persistSessionState({ changes: { sampleDocuments }, remove });
  setStatusBanner(refs, file ? 'File removed from Experience Bank.' : 'Cleared all uploaded files.', 'success');
  renderUi(refs);
  (sampleDocuments.length ? refs.bankFiles.querySelector('summary') : refs.samplesDropZone).focus();
}

async function addSingleJobFromInputs(refs) {
  const company = refs.jobCompanyInput.value.trim();
  const role = refs.jobRoleInput.value.trim();
  const description = refs.jobDescriptionInput.value.trim();

  if (!description) {
    setStatusBanner(refs, 'Add a job description before creating a job.', 'warn');
    return;
  }

  const newJob = createCoverLetterJob({ company, role, description });
  const firstJob = !state.jobs.length;
  const standalone = firstJob && questionDrafts.get(null);
  if (standalone?.recovery) {
    setStatusBanner(refs, 'Choose which draft to keep in Application Questions before adding your first job.', 'warn');
    return;
  }
  if (firstJob && draftingAnswers.has(null)) {
    setStatusBanner(refs, 'Answers are still being drafted. Add this job when they finish.', 'warn');
    return;
  }
  // Move what is on screen, including text whose last save failed.
  const movedData = standalone && Object.keys(standalone.data).length
    ? { ...standalone.data, version: crypto.randomUUID() } : null;
  if (standalone) {
    standalone.moving = true;
    if (standalone.form) standalone.form.inert = true;
  }
  try {
    await persistSessionState({
      changes: current => ({ jobs: [...current.jobs, newJob], selectedJobId: current.selectedJobId || newJob.id }),
      checks: firstJob ? [questionCheck(null, standalone?.data)] : [],
      remove: firstJob ? [questionKey(null)] : [],
      json: movedData ? [[questionKey(newJob.id), movedData]] : []
    });
  } finally {
    if (standalone) {
      standalone.moving = false;
      if (standalone.form) standalone.form.inert = false;
    }
  }
  // Keep standalone answers accessible when the user adds their first posting.
  if (standalone) {
    standalone.id = newJob.id;
    if (movedData) {
      standalone.data = movedData;
      standalone.savedVersion = movedData.version;
      standalone.unsaved = false;
      try { sessionStorage.removeItem(pendingQuestionKey(null)); } catch { /* Storage may be restricted. */ }
      if (standalone.notice) showQuestionSaveStatus(standalone);
    }
    questionDrafts.set(newJob.id, standalone);
    questionDrafts.delete(null);
  }

  refs.jobCompanyInput.value = '';
  refs.jobRoleInput.value = '';
  refs.jobDescriptionInput.value = '';

  setStatusBanner(refs, `Added job: ${formatJobDisplayName(newJob)}`, 'success');
  renderUi(refs);
  setMascotMood('happy', 'Added! Queue up more, or hit Generate.');
  await renderSelectedPreview(refs);
}

function getContextText(paragraphs) {
  return (Array.isArray(paragraphs) ? paragraphs : [])
    .map(p => p.text)
    .join('\n');
}

function warnIfDocumentWillBeTruncated(refs, text, cap) {
  const value = String(text || '');
  if (value.length <= cap) return false;
  showTruncationWarning(refs, cap);
  return true;
}

function showTruncationWarning(refs, cap) {
  const rounded = Math.round(cap / 1000);
  setStatusBanner(
    refs,
    `This document is long; only the first ~${rounded},000 characters will be sent to the AI.`,
    'warn'
  );
}

function stripCommentOperations(operations) {
  return (Array.isArray(operations) ? operations : []).filter(operation => operation?.type !== 'comment');
}

async function clearTailoredApplications(refs) {
  if (!await flushEditorBeforeAction(refs)) return;
  if (state.jobs.length === 0) {
    setStatusBanner(refs, 'No tailored applications to remove.', 'warn');
    return;
  }

  if (!confirmQuestionRemoval(state.jobs)) return;
  const removed = state.jobs;
  await persistSessionState({
    // Keep a job added while this was being confirmed.
    changes: current => {
      const jobs = current.jobs.filter(job => !removed.includes(job));
      return { jobs, selectedJobId: jobs[0]?.id || null, previewType: 'coverLetter' };
    },
    ...jobRemovalWrites(removed)
  });

  setStatusBanner(refs, 'Removed all tailored applications.', 'success');
  renderUi(refs);
  await renderSelectedPreview(refs);
}

async function removeTailoredApplicationById(refs, jobId) {
  const normalizedId = String(jobId || '').trim();
  if (!normalizedId) return;
  if (state.isRunning) {
    setStatusBanner(refs, 'Wait for generation to finish before removing an application.', 'warn');
    return;
  }

  const job = state.jobs.find(item => item.id === normalizedId);
  if (!job) return;
  if (!await flushEditorBeforeAction(refs)) return;
  if (!confirmQuestionRemoval([job])) return;

  await persistSessionState({
    changes: current => {
      const jobs = current.jobs.filter(item => item.id !== normalizedId);
      return { jobs, selectedJobId: current.selectedJobId === normalizedId ? jobs[0]?.id || null : current.selectedJobId };
    },
    ...jobRemovalWrites([job])
  });
  setStatusBanner(refs, `Removed application: ${formatJobDisplayName(job)}`, 'success');
  renderUi(refs);
  await renderSelectedPreview(refs);
}

function confirmQuestionRemoval(jobs) {
  const count = jobs.filter(job => hasQuestions(questionDrafts.get(job.id))).length;
  return !count || confirm(`This will permanently delete the questions and answers for ${count} ${count === 1 ? 'job' : 'jobs'}. Continue?`);
}

function jobRemovalWrites(jobs) {
  const keys = jobs.flatMap(job => [job.storage.resultKey, job.storage.resumeResultKey]);
  return {
    checks: jobs.map(job => questionCheck(job.id, questionDrafts.get(job.id)?.data)),
    remove: [...jobs.flatMap(job => [job.storage.detailsKey, questionKey(job.id)]), ...keys.flatMap(key => [
      key, getAcceptBackupKey(key), draftKeyFor(key)
    ])],
    // Keep a tombstone epoch so an editor in another tab cannot resurrect a draft.
    increment: keys.map(key => `${draftKeyFor(key)}:source-version`)
  };
}

function getAcceptBackupKey(storageKey) {
  return `${storageKey}:pre-accept`;
}

async function acceptAllPreviewRedlines(refs) {
  if (state.isRunning) {
    setStatusBanner(refs, 'Wait for generation to finish before accepting changes.', 'warn');
    return;
  }

  const selectedJob = getSelectedJob();
  if (!selectedJob) {
    setStatusBanner(refs, 'Select a tailored application first.', 'warn');
    return;
  }

  const isResumePreview = state.previewType === 'resume';
  const storageKey = isResumePreview
    ? selectedJob.storage.resumeResultKey
    : selectedJob.storage.resultKey;
  if (!storageKey) {
    setStatusBanner(refs, 'No generated preview document is available.', 'warn');
    return;
  }

  if (!await flushEditorBeforeAction(refs)) return;
  const checks = await documentChecks(state.store, [storageKey]);
  const sourceBlob = await effectiveDocumentBlob(storageKey);
  if (!sourceBlob) {
    setStatusBanner(
      refs,
      isResumePreview
        ? 'No tailored resume exists for this application yet.'
        : 'No tailored cover letter exists for this application yet.',
      'warn'
    );
    return;
  }

  try {
    setStatusBanner(
      refs,
      `Accepting tracked changes for ${isResumePreview ? 'resume' : 'cover letter'} preview...`,
      'info'
    );

    const zip = await loadDocxZipFromBlob(sourceBlob);
    const acceptance = await acceptAllTrackedChangesInZip({
      zip,
      allAuthors: true
    });

    if (!acceptance.hasChanges) {
      setStatusBanner(refs, 'No tracked changes found to accept in this preview.', 'warn');
      await renderSelectedPreview(refs);
      return;
    }

    // Back up the tracked-changes version before overwriting (B5) so an Undo
    // can restore it.
    const backupKey = getAcceptBackupKey(storageKey);
    const updatedBlob = await generateBlobFromZip(zip);
    await persistSessionState({
      jobUpdates: [{
        id: selectedJob.id,
        change: job => ({ hasAcceptBackup: { ...job.hasAcceptBackup, [isResumePreview ? 'resume' : 'coverLetter']: true } })
      }],
      checks, blobs: [[backupKey, sourceBlob], [storageKey, updatedBlob]],
      remove: [draftKeyFor(storageKey)], increment: [`${draftKeyFor(storageKey)}:source-version`]
    });

    renderUi(refs);
    await renderSelectedPreview(refs);
    setStatusBanner(
      refs,
      `Accepted ${acceptance.acceptedCount} tracked change${acceptance.acceptedCount === 1 ? '' : 's'} in the ${isResumePreview ? 'resume' : 'cover letter'}.`,
      'success'
    );
    setMascotMood('cheer', 'Looks sharp. Ready to export.');
  } catch (error) {
    setStatusBanner(refs, `Accept-all failed: ${error?.message || String(error)}`, 'error');
    setMascotMood('soft', "Hmm, that didn't take — try once more.");
  }
}

async function undoAcceptAllRedlines(refs) {
  if (state.isRunning) {
    setStatusBanner(refs, 'Wait for generation to finish before undoing accept.', 'warn');
    return;
  }

  const selectedJob = getSelectedJob();
  if (!selectedJob) {
    setStatusBanner(refs, 'Select a tailored application first.', 'warn');
    return;
  }

  const isResumePreview = state.previewType === 'resume';
  const storageKey = isResumePreview
    ? selectedJob.storage.resumeResultKey
    : selectedJob.storage.resultKey;
  if (!storageKey) {
    setStatusBanner(refs, 'No generated preview document is available.', 'warn');
    return;
  }

  const backupKey = getAcceptBackupKey(storageKey);
  if (!await flushEditorBeforeAction(refs)) return;
  const checks = await documentChecks(state.store, [storageKey]);
  const backupBlob = await state.store.getBlob(backupKey);
  if (!backupBlob) {
    setStatusBanner(refs, 'No tracked-changes backup is available to restore.', 'warn');
    return;
  }
  const accepted = await readDraftDocument(state.store, storageKey);
  if (accepted.blob !== accepted.sourceBlob
      && !confirm('Undo Accept will also delete the edits you made after accepting. This can’t be undone. Continue?')) return;

  try {
    await persistSessionState({
      jobUpdates: [{
        id: selectedJob.id,
        change: job => ({ hasAcceptBackup: { ...job.hasAcceptBackup, [isResumePreview ? 'resume' : 'coverLetter']: false } })
      }],
      checks, blobs: [[storageKey, backupBlob]], remove: [backupKey, draftKeyFor(storageKey)],
      increment: [`${draftKeyFor(storageKey)}:source-version`]
    });

    renderUi(refs);
    await renderSelectedPreview(refs);
    setStatusBanner(refs, 'Restored tracked-changes version.', 'success');
  } catch (error) {
    setStatusBanner(refs, `Undo accept failed: ${error?.message || String(error)}`, 'error');
  }
}

async function persistJobResult(job, coverLetterZip, resumeZip, details, checks, inferred) {
  const blobs = [[job.storage.resultKey, await generateBlobFromZip(coverLetterZip)]];
  if (resumeZip) blobs.push([job.storage.resumeResultKey, await generateBlobFromZip(resumeZip)]);
  const keys = [job.storage.resultKey, job.storage.resumeResultKey];
  const { company, role, description, ...generated } = job;
  await persistSessionState({
    // The user can rename a job mid-run. Inferred names only fill blanks.
    jobUpdates: [{
      id: job.id,
      change: live => ({ ...generated, company: live.company || inferred.company, role: live.role || inferred.role })
    }],
    checks, blobs, json: [[job.storage.detailsKey, details]],
    remove: [
      ...keys.flatMap(key => [draftKeyFor(key), getAcceptBackupKey(key)]),
      ...(!resumeZip ? [job.storage.resumeResultKey] : [])
    ],
    increment: keys.map(key => `${draftKeyFor(key)}:source-version`)
  });
}

async function repairFailedOperationsOnce({
  zip,
  applyResult,
  label,
  refs,
  job,
  generateRedlines
}) {
  const allResults = Array.isArray(applyResult?.results) ? applyResult.results : [];
  const failedResults = allResults
    .filter(result => result && !result.success);
  const targetingFailures = failedResults.filter(isTargetingFailure);
  if (!zip || targetingFailures.length === 0) return applyResult;

  const currentParagraphs = await extractDocumentParagraphs(zip);
  const reconciled = reconcileOperationsWithParagraphs(targetingFailures, currentParagraphs, {
    onInfo: message => console.info(`[Application Station] ${message}`)
  });
  const retryResults = reconciled.filter((op, index) => {
    const original = targetingFailures[index];
    return op
      && original
      && (op.target !== original.target || op.targetRef !== original.targetRef);
  });
  const operationFields = new Set([
    'type', 'target', 'targetRef', 'targetEnd', 'targetEndRef', 'modified',
    'replacements', 'textToComment', 'commentContent', 'textToHighlight',
    'color', 'listMarkers'
  ]);
  const retryOperations = retryResults.map(result => Object.fromEntries(
    Object.entries(result).filter(([key]) => operationFields.has(key))
  ));

  if (retryOperations.length === 0) return applyResult;

  updateRunProgress(refs, job, `Repairing ${label} edits`, { completed: 0, total: retryOperations.length });
  const retryApply = await applyOperationsInBatches({
    zip,
    operations: retryOperations,
    author: AUTHOR_NAME,
    batchSize: OPERATION_BATCH_SIZE,
    generateRedlines,
    onProgress: progress => {
      updateRunProgress(
        refs,
        job,
        `Repairing ${label} edits (${progress.completed}/${progress.totalOperations})`,
        { completed: progress.completed, total: progress.totalOperations }
      );
    }
  });

  const retryResultKeys = new Set(retryOperations.map(op => `${op.type}|${op.targetRef}|${op.target}`));
  const retriedOriginals = new Set();
  targetingFailures.forEach((result, index) => {
    const retryOp = reconciled[index];
    if (!retryOp) return;
    const key = `${retryOp.type}|${retryOp.targetRef}|${retryOp.target}`;
    if (retryResultKeys.has(key)) retriedOriginals.add(result);
  });
  const carriedResults = allResults.filter(result => !retriedOriginals.has(result));
  const mergedResults = [
    ...carriedResults,
    ...(Array.isArray(retryApply.results) ? retryApply.results : [])
  ];

  const mergeValidation = (first, second) => {
    const validations = [first, second].filter(value => value && typeof value === 'object');
    const issues = validations.flatMap(value => Array.isArray(value.issues) ? value.issues : []);
    const errors = validations.map(value => value.error).filter(Boolean);
    const error = [...new Set(errors.map(value => String(value)))].join(' | ') || null;
    return {
      ...(validations[validations.length - 1] || {}),
      ok: validations.every(value => value.ok !== false),
      error,
      issues: issues.filter((issue, index) => issues.findIndex(other => JSON.stringify(other) === JSON.stringify(issue)) === index)
    };
  };
  const validation = mergeValidation(applyResult.validation, retryApply.validation);

  return {
    results: mergedResults,
    validation,
    failures: summarizeOperationFailures(mergedResults),
    warnings: summarizeOperationWarnings(mergedResults)
  };
}

// Returns a user-facing error string when a run cannot start, or null when the
// preconditions are satisfied. Centralized so runAllJobs/runSelectedJob can
// bail out before flipping any job to 'preparing' (B1), and runJob can reset
// stuck statuses on its belt-and-braces early exits.
function getApiKeyError(refs) {
  const apiKey = refs.apiKeyInput.value.trim();
  if (!apiKey) return 'Enter a Gemini API key first.';
  if (!hasValidatedApiKey(apiKey)) return 'Validate your Gemini API key in Settings before generating.';
  return null;
}

function getRunPreconditionError(refs) {
  const keyError = getApiKeyError(refs);
  if (keyError) return keyError;
  if (!hasBaseDocument()) return 'Upload a base cover letter first.';
  return null;
}

function updateRunProgress(refs, job, stage, progress = {}) {
  if (!state.isRunning) return;
  const completed = Number(progress.completed ?? 0);
  const total = Number(progress.total ?? 1);
  showProgressStrip(refs, {
    label: `${stage} — ${formatJobDisplayName(job)}`,
    completed,
    total
  });
}

async function runJob(job, refs, inputs, progressContext) {
  const liveJob = job;
  const previousStatus = job.status;
  job = structuredClone(job);
  liveJob.runtime.previousStatus = previousStatus;
  const { apiKey, baseBlob, resumeBlob, promptSettings, editMode, includeComments } = inputs;
  const promptJob = inputs.jobMetadata.get(job.id);
  let coverLetterZip = null;
  let resumeZip = null;

  try {
    const sampleLettersText = retrieveJobSamples(inputs.searchSamples, promptJob);
    job.status = 'preparing';
    liveJob.status = job.status;
    job.failedOperations = [];
    job.applyWarnings = [];
    job.validationError = '';
    // Re-running a job clears any accept-backup state (B5).
    job.hasAcceptBackup = { coverLetter: false, resume: false };
    renderUi(refs);
    updateRunProgress(refs, job, 'Preparing', progressContext);
    setMascotMood('writing', `Tailoring ${formatJobDisplayName(job)}…`, 0);

    const preparedBase = await tailoringSources.prepare(BASE_SOURCE_KEY, baseBlob);
    coverLetterZip = preparedBase.doc;
    const baseParagraphs = preparedBase.paragraphs;

    const preparedResume = resumeBlob ? await tailoringSources.prepare(RESUME_SOURCE_KEY, resumeBlob) : null;
    const resumeParagraphs = preparedResume?.paragraphs || [];
    const hasResumeSource = Boolean(resumeBlob && resumeParagraphs.length > 0);
    if (hasResumeSource) {
      resumeZip = preparedResume.doc;
    }

    const baseLetterText = getContextText(baseParagraphs);
    const resumeText = getContextText(resumeParagraphs);

    job.status = 'tailoring';
    liveJob.status = job.status;
    renderUi(refs);
    updateRunProgress(refs, job, 'Tailoring', progressContext);

    // Cover letter and resume tailoring are independent network calls — run them together.
    const [coverLetterResponse, resumeResponse] = await Promise.allSettled([
      generateTailoredCoverLetter({
        apiKey,
        model: promptSettings.model,
        promptSettings,
        baseLetterText,
        paragraphs: baseParagraphs,
        resumeText,
        sampleLettersText,
        job: promptJob,
        mode: editMode,
        redlineCap: REDLINE_CAP
      }),
      (hasResumeSource && resumeZip)
        ? generateTailoredResume({
          apiKey,
          model: promptSettings.model,
          promptSettings,
          resumeText,
          paragraphs: resumeParagraphs,
          baseLetterText,
          sampleLettersText,
          job: promptJob,
          mode: editMode,
          redlineCap: REDLINE_CAP
        })
        : Promise.resolve(null)
    ]);
    if (coverLetterResponse.status === 'rejected') throw coverLetterResponse.reason;
    if (resumeResponse.status === 'rejected') throw resumeResponse.reason;
    const aiOutput = coverLetterResponse.value;
    const resumeAiOutput = resumeResponse.value;

    // Prefer cover-letter inferences, then fall back to resume inferences.
    const inferred = {
      company: job.company ? '' : aiOutput.inferredCompany || resumeAiOutput?.inferredCompany || '',
      role: job.role ? '' : aiOutput.inferredRole || resumeAiOutput?.inferredRole || ''
    };
    job.company ||= inferred.company;
    job.role ||= inferred.role;

    const prepareOperations = (rawOperations, paragraphs) => {
      const reconciled = reconcileOperationsWithParagraphs(
        normalizeAndFilterOperations(rawOperations),
        paragraphs
      );
      return includeComments ? reconciled : stripCommentOperations(reconciled);
    };

    const coverLetterOperations = prepareOperations(aiOutput.operations, baseParagraphs);
    const resumeOperations = resumeAiOutput
      ? prepareOperations(resumeAiOutput.operations, resumeParagraphs)
      : [];

    job.status = 'applying';
    liveJob.status = job.status;
    renderUi(refs);
    updateRunProgress(refs, job, 'Applying edits', progressContext);

    const emptyApply = { results: [], validation: { ok: true, error: null }, failures: [] };

    let coverLetterApply = emptyApply;
    if (coverLetterOperations.length > 0) {
      coverLetterApply = await applyOperationsInBatches({
        zip: coverLetterZip,
        operations: coverLetterOperations,
        author: AUTHOR_NAME,
        batchSize: OPERATION_BATCH_SIZE,
        generateRedlines: editMode === 'track',
        onProgress: progress => {
          updateRunProgress(refs, job, `Applying cover letter edits (${progress.completed}/${progress.totalOperations})`, progressContext);
        }
      });
    }

    let resumeApply = emptyApply;
    if (resumeOperations.length > 0 && resumeZip) {
      resumeApply = await applyOperationsInBatches({
        zip: resumeZip,
        operations: resumeOperations,
        author: AUTHOR_NAME,
        batchSize: OPERATION_BATCH_SIZE,
        generateRedlines: editMode === 'track',
        onProgress: progress => {
          updateRunProgress(refs, job, `Applying resume edits (${progress.completed}/${progress.totalOperations})`, progressContext);
        }
      });
    }

    if (coverLetterApply.failures.length > 0) {
      coverLetterApply = await repairFailedOperationsOnce({
        zip: coverLetterZip,
        applyResult: coverLetterApply,
        label: 'cover letter',
        refs,
        job,
        generateRedlines: editMode === 'track'
      });
    }

    if (resumeApply.failures.length > 0 && resumeZip) {
      resumeApply = await repairFailedOperationsOnce({
        zip: resumeZip,
        applyResult: resumeApply,
        label: 'resume',
        refs,
        job,
        generateRedlines: editMode === 'track'
      });
    }

    job.recommendation = aiOutput.recommendation;
    job.coverLetterOperationCount = coverLetterOperations.length;
    job.resumeOperationCount = resumeOperations.length;
    job.operationCount = job.coverLetterOperationCount + job.resumeOperationCount;

    // Surface which specific edits did not land (engine error or target text not found),
    // labelled by document so the user can tell what was dropped.
    const labelFailures = (failures, label) => failures.map(text => `${label}: ${text}`);
    job.failedOperations = [
      ...labelFailures(coverLetterApply.failures, 'Cover letter'),
      ...labelFailures(resumeApply.failures, 'Resume')
    ];
    job.failedOperationCount = job.failedOperations.length;
    job.applyWarnings = [
      ...labelFailures(summarizeOperationWarnings(coverLetterApply.results), 'Cover letter'),
      ...labelFailures(summarizeOperationWarnings(resumeApply.results), 'Resume')
    ];

    // A package that fails OOXML validation may be corrupt — never report it as clean.
    const validationErrors = [
      coverLetterApply.validation.ok ? null : `Cover letter: ${coverLetterApply.validation.error}`,
      resumeApply.validation.ok ? null : `Resume: ${resumeApply.validation.error}`
    ].filter(Boolean);
    job.validationError = validationErrors.join(' | ');

    job.status = (job.failedOperationCount > 0 || validationErrors.length > 0) ? 'partial' : 'done';
    job.generatedMode = editMode;
    job.lastAttemptError = '';
    job.runtime.error = null;

    await persistJobResult(job, coverLetterZip, resumeZip, {
      recommendation: aiOutput.recommendation,
      coverLetter: {
        operations: coverLetterOperations,
        operationResults: coverLetterApply.results,
        validation: coverLetterApply.validation
      },
      resume: {
        recommendation: resumeAiOutput?.recommendation || '',
        operations: resumeOperations,
        operationResults: resumeApply.results,
        validation: resumeApply.validation
      },
      failedOperations: job.failedOperations,
      applyWarnings: job.applyWarnings,
      validationError: job.validationError,
      mode: editMode
    }, inputs.outputChecks.get(job.id), inferred);

    const hasWarnings = getReportableEditWarnings(job).length > 0;
    const statusLevel = job.status === 'partial' || hasWarnings ? 'warn' : 'success';
    const partialNote = validationErrors.length > 0
      ? ` ${job.failedOperationCount} edit(s) not applied; output may be invalid.`
      : (job.failedOperationCount > 0 ? ` ${job.failedOperationCount} edit(s) could not be applied.` : '');
    const warningNote = hasWarnings
      ? ' Review the edit notes and tracked changes before exporting.'
      : '';
    const outcomeMessage = `${JOB_STATUS_LABELS[job.status]}: ${formatJobDisplayName(liveJob)} (${job.coverLetterOperationCount} cover letter + ${job.resumeOperationCount} resume operations).${partialNote}${warningNote}`;
    if (state.isRunning) showToast(refs, outcomeMessage, statusLevel, statusLevel === 'warn' ? 3600 : 2600);
    else setStatusBanner(refs, outcomeMessage, statusLevel);
    if (job.status === 'partial') {
      setMascotMood('soft', 'Done, though a few edits were skipped.');
    } else {
      setMascotMood('cheer', 'Done! Review my redlines when ready.');
    }
  } catch (error) {
    liveJob.status = ['done', 'partial'].includes(previousStatus) ? previousStatus : 'failed';
    liveJob.runtime.error = error?.message || String(error);
    liveJob.lastAttemptError = liveJob.runtime.error;
    delete liveJob.runtime.previousStatus;
    if (liveJob.status === 'failed') liveJob.recommendation = `Generation failed: ${liveJob.runtime.error}`;
    const failureMessage = `Failed ${formatJobDisplayName(liveJob)}: ${liveJob.runtime.error}`;
    if (state.isRunning) showToast(refs, failureMessage, 'error', 5000);
    else setStatusBanner(refs, failureMessage, 'error');
    setMascotMood('soft', "That one didn't work — let's retry together.");
    await persistSessionState();
  }

  renderUi(refs);
  if (job.id === state.selectedJobId) {
    await renderSelectedPreview(refs);
  }
}

async function runGeneration(refs, { batch = false, job = getSelectedJob() } = {}) {
  if (!sessionReady || state.isRunning || changingDocumentEditing || pendingDocumentMutations > 0) return;
  const jobs = batch ? getQueuedJobs() : (job ? [job] : []);
  // With nothing queued the button reads Redo All.
  if (batch && jobs.length === 0) {
    jobs.push(...state.jobs.filter(item => ['done', 'partial', 'failed'].includes(item.status)));
  }
  if (jobs.length === 0) {
    setStatusBanner(refs, batch ? 'Add jobs before running batch generation.' : 'Select a job first.', 'warn');
    return;
  }

  const preconditionError = getRunPreconditionError(refs);
  if (preconditionError) {
    setStatusBanner(refs, preconditionError, 'warn');
    if (/API key/i.test(preconditionError)) openSettingsModal(refs);
    return;
  }
  const answering = jobs.find(item => draftingAnswers.has(item.id));
  if (answering) {
    setStatusBanner(refs, `Answers for ${formatJobDisplayName(answering)} are still being drafted. Generate when they finish.`, 'warn');
    return;
  }

  const inputs = {
    apiKey: refs.apiKeyInput.value.trim(),
    promptSettings: { ...state.promptSettings },
    editMode: state.editMode,
    includeComments: state.includeComments,
    jobMetadata: new Map(jobs.map(({ id, company, role, description }) => [id, { company, role, description }])),
    searchSamples: sampleSearch(state.sampleDocuments, state.savedAnswers)
  };
  state.isRunning = true;
  for (const { id } of jobs) generatingJobs.add(id);
  try {
    refreshControls(refs);
    await setEditorEditingEnabled(refs, false);
    if (!await flushEditorBeforeAction(refs)) return;
    inputs.outputChecks = new Map(await Promise.all(jobs.map(async item => [
      item.id, await documentChecks(state.store, [item.storage.resultKey, item.storage.resumeResultKey])
    ])));
    const documents = await readCurrentDocuments([BASE_SOURCE_KEY, RESUME_SOURCE_KEY],
      'Saved sources or jobs changed in another tab. Reload before generating.');
    inputs.baseBlob = documents[BASE_SOURCE_KEY].blob;
    inputs.resumeBlob = documents[RESUME_SOURCE_KEY].blob;
    if (!inputs.baseBlob) {
      setStatusBanner(refs, 'Base cover letter is missing from local storage.', 'error');
      return;
    }

    if (!batch) {
      await runJob(jobs[0], refs, inputs, { completed: 0, total: 1 });
      return;
    }

    let completedJobs = 0;
    const progressContext = {
      get completed() { return completedJobs; },
      total: jobs.length
    };

    // The batch owns a fixed job list. New jobs stay queued for the next run.
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < jobs.length) {
        const nextJob = jobs[nextIndex++];
        if (!state.selectedJobId) state.selectedJobId = nextJob.id;
        await runJob(nextJob, refs, inputs, progressContext);
        generatingJobs.delete(nextJob.id);
        completedJobs += 1;
        showProgressStrip(refs, {
          label: `Tailoring ${completedJobs} of ${jobs.length} complete`,
          completed: completedJobs,
          total: jobs.length
        });
      }
    };

    const workerCount = Math.min(RUN_ALL_CONCURRENCY, jobs.length);
    const workers = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    const failure = workers.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;

    await renderSelectedPreview(refs);
    const hasFailures = jobs.some(item => item.status === 'failed' || item.status === 'partial' || item.lastAttemptError);
    setStatusBanner(refs, hasFailures ? 'Batch generation finished with issues. Review the application queue.' : 'Batch generation complete.', hasFailures ? 'warn' : 'success');
    if (!hasFailures) setMascotMood('cheer', 'All letters tailored!');
  } catch (error) {
    setStatusBanner(refs, `Generation could not finish: ${error?.message || String(error)}`, 'error');
  } finally {
    try {
      await setEditorEditingEnabled(refs, true);
    } finally {
      state.isRunning = false;
      generatingJobs.clear();
      hideProgressStrip(refs);
      renderUi(refs);
    }
  }
}

async function runDocumentMutation(refs, operation) {
  if (!sessionReady || state.isRunning || pendingDocumentMutations || changingDocumentEditing) {
    setStatusBanner(refs, startupFailed ? 'Your saved applications couldn’t be loaded. Reload this page and try again.'
      : 'Wait for the current document action to finish.', 'warn');
    return;
  }
  pendingDocumentMutations += 1;
  let finished;
  documentMutation = new Promise(resolve => { finished = resolve; });
  try {
    refreshControls(refs);
    await setEditorEditingEnabled(refs, false);
    if (!await flushEditorBeforeAction(refs)) return;
    return await operation();
  } catch (error) {
    const editorNote = usesWordcraftPreview ? ' Export any open edits through the editor’s File menu first.' : '';
    setStatusBanner(refs, error?.name === 'ConflictError'
      ? `This change was not saved, because another tab made changes. Reload this page, then try again.${editorNote}`
      : `Couldn’t save this change: ${error?.message || String(error)}`, 'error');
  } finally {
    pendingDocumentMutations -= 1;
    finished();
    await setEditorEditingEnabled(refs, true);
    refreshControls(refs);
  }
}

async function selectPreview(refs, jobId, previewType) {
  if (pendingDocumentMutations) {
    // A toast leaves the document action's own status and the progress strip in place.
    showToast(refs, 'Wait for the current document action to finish, then try again.', 'warn', 3600);
    return false;
  }
  const request = ++selectionRequest;
  if (!await flushEditorBeforeAction(refs, { allowCleanExternal: true })) return false;
  if (request !== selectionRequest || (jobId && !state.jobs.some(job => job.id === jobId))) return false;
  if (jobId) state.selectedJobId = jobId;
  if (previewType) state.previewType = previewType;
  renderUi(refs);
  // Selection is local to this tab and does not overwrite another tab's session.
  await renderSelectedPreview(refs);
  return request === selectionRequest && (!jobId || state.selectedJobId === jobId);
}

async function downloadSelectedJob(refs) {
  if (!await flushEditorBeforeAction(refs)) return;
  try {
    const selectedJob = getSelectedJob();
    if (!selectedJob) return;

    const documents = await readExportDocuments([selectedJob]);
    const coverLetterBlob = documents[selectedJob.storage.resultKey].blob;
    if (!coverLetterBlob) {
      setStatusBanner(refs, 'No generated file found for selected job yet.', 'warn');
      return;
    }

    const resumeBlob = documents[selectedJob.storage.resumeResultKey].blob;
    if (resumeBlob) {
      const archiveBlob = await createArchiveBlob([
        { name: buildOutputFileName(selectedJob), blob: coverLetterBlob },
        { name: buildResumeOutputFileName(selectedJob), blob: resumeBlob }
      ]);
      const bundleName = buildJobBundleName(selectedJob);
      downloadBlob(archiveBlob, bundleName);
      setStatusBanner(refs, `Exported ${bundleName}`, 'success');
      setMascotMood('cheer', 'Off it goes — good luck out there!');
      return;
    }

    const outputName = buildOutputFileName(selectedJob);
    downloadBlob(coverLetterBlob, outputName);
    setStatusBanner(refs, `Exported ${outputName}`, 'success');
    setMascotMood('cheer', 'Off it goes — good luck out there!');
  } catch (error) {
    console.warn('[Export failed]', error);
    setStatusBanner(refs, `Couldn’t export your documents: ${error?.message || String(error)}`, 'error');
  }
}

async function downloadAllJobs(refs) {
  if (!await flushEditorBeforeAction(refs)) return;
  try {
    const jobs = state.jobs.filter(job => ['done', 'partial'].includes(job.status));
    const documents = await readExportDocuments(jobs);
    const fileGroups = jobs.map(job => {
      const coverLetterBlob = documents[job.storage.resultKey].blob;
      if (!coverLetterBlob) return [];

      const group = [{ name: buildOutputFileName(job), blob: coverLetterBlob }];
      const resumeBlob = documents[job.storage.resumeResultKey].blob;
      if (resumeBlob) {
        group.push({ name: buildResumeOutputFileName(job), blob: resumeBlob });
      }
      return group;
    });
    const files = fileGroups.flat();

    if (files.length === 0) {
      setStatusBanner(refs, 'No generated letters to export yet.', 'warn');
      return;
    }

    const archiveBlob = await createArchiveBlob(files);
    downloadBlob(archiveBlob, 'cover-letters-batch.zip');
    setStatusBanner(refs, `Exported ${files.length} tailored file(s).`, 'success');
    setMascotMood('cheer', `${files.length} letter${files.length === 1 ? '' : 's'} out the door — good luck!`);
  } catch (error) {
    console.warn('[Export failed]', error);
    setStatusBanner(refs, `Couldn’t export your documents: ${error?.message || String(error)}`, 'error');
  }
}

function readExportDocuments(jobs) {
  return readCurrentDocuments(jobs.flatMap(job => [job.storage.resultKey, job.storage.resumeResultKey]),
    'Saved applications changed in another tab. Reload before exporting.');
}

// Reading in the session queue means a save from this tab cannot land before the comparison.
function readCurrentDocuments(keys, conflictMessage) {
  return queueSessionWrite(async () => {
    const { documents, json } = await readDocuments(state.store, keys, [SESSION_STATE_KEY]);
    if ((json[SESSION_STATE_KEY]?.revision ?? null) !== sessionRevision) throw new Error(conflictMessage);
    return documents;
  });
}

function wireDropZone(refs, dropZoneKey, fileInputKey, onFiles) {
  const dropZone = refs[dropZoneKey];
  const fileInput = refs[fileInputKey];
  const importFiles = async files => {
    if (!files.length) return;
    try {
      await onFiles(files);
    } catch (error) {
      console.warn('[Document upload failed]', error);
      setStatusBanner(refs, `Couldn’t load the selected document(s): ${error?.message || String(error)}`, 'error');
    }
  };

  const preventDefaults = event => {
    event.preventDefault();
    event.stopPropagation();
  };

  for (const eventName of ['dragenter', 'dragover']) {
    dropZone.addEventListener(eventName, event => {
      preventDefaults(event);
      setDropZoneActive(refs, dropZoneKey, true);
    });
  }

  for (const eventName of ['dragleave', 'dragend', 'drop']) {
    dropZone.addEventListener(eventName, event => {
      preventDefaults(event);
      setDropZoneActive(refs, dropZoneKey, false);
    });
  }

  dropZone.addEventListener('drop', event => {
    void importFiles(Array.from(event.dataTransfer?.files || []));
  });

  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput.click();
    }
  });

  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files || []);
    fileInput.value = '';
    void importFiles(files);
  });
}

async function init() {
  window.addEventListener('beforeunload', warnBeforeLeaving);
  const refs = getUiRefs();
  refs.previewQuestionsBtn.disabled = true;
  const tabs = refs.previewQuestionsBtn.parentElement;
  const desktopHeader = tabs.parentElement;
  const compact = window.matchMedia('(max-width: 1280px)');
  const placeTabs = () => {
    if (compact.matches) refs.workspace.prepend(tabs);
    else desktopHeader.append(tabs);
  };
  compact.addEventListener('change', placeTabs);
  placeTabs();
  refs.questionSetupBtn.addEventListener('click', () => {
    const expanded = refs.questionSetupBtn.getAttribute('aria-expanded') === 'true';
    refs.questionSetupBtn.setAttribute('aria-expanded', String(!expanded));
  });
  initMascot();
  state.store = await createDocumentStore({ name: document.documentElement.dataset.documentStore || undefined });

  let editingEnabled = document.documentElement.dataset.previewEngine === 'wordcraft';
  try {
    const saved = localStorage.getItem(editingPreferenceKey());
    if (saved !== null) editingEnabled = saved === 'true';
  } catch { /* Start with the page default. */ }
  applyDocumentEditingMode(editingEnabled);
  const editingToggle = document.getElementById('documentEditingToggle');
  if (editingToggle) {
    editingToggle.checked = editingEnabled;
    editingToggle.addEventListener('change', () => changeDocumentEditing(refs, editingToggle.checked));
  }

  const versionLink = document.querySelector('[data-version-link]');
  versionLink?.addEventListener('click', async event => {
    // Opening a separate tab leaves this editor intact. Same-tab navigation saves first.
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    if (versionLink.getAttribute('aria-busy') === 'true') return;
    if (state.isRunning || draftingAnswers.size) {
      setStatusBanner(refs, `Please wait for ${state.isRunning ? 'tailoring' : 'your answers'} to finish before switching versions.`, 'info');
      return;
    }
    versionLink.setAttribute('aria-busy', 'true');
    try {
      if (await flushEditorBeforeAction(refs) && !state.isRunning) window.location.assign(versionLink.href);
    } finally {
      versionLink.removeAttribute('aria-busy');
    }
  });

  console.info(`[Application Station] App version ${APP_VERSION}`);

  populateModelSelect(refs);
  const storedPromptSettings = getStoredPromptSettings();
  state.promptSettings = normalizePromptSettings(storedPromptSettings);
  refs.modelSelect.value = state.promptSettings.model;
  refs.promptGuidanceInput.value = state.promptSettings.extraGuidance;
  refs.promptGuidanceInput.addEventListener('input', () => {
    state.promptSettings.extraGuidance = refs.promptGuidanceInput.value;
    setStoredPromptSettings(state.promptSettings);
  });

  const prefersDark = globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches || false;
  state.theme = getStoredTheme() || (prefersDark ? 'dark' : 'light');
  applyTheme(refs, state.theme);

  state.editMode = getStoredEditMode();
  setModeButtons(refs, state.editMode);
  state.includeComments = getStoredIncludeComments();
  refs.includeCommentsToggle.checked = state.includeComments;
  state.onboarding.dismissed = getStoredOnboardingDismissed();
  state.onboarding.forcedOpen = false;

  refs.apiKeyInput.value = getStoredApiKey();
  refs.apiKeyInput.addEventListener('input', () => {
    apiValidationRequest += 1;
    state.isValidatingApiKey = false;
    refreshControls(refs);
    refreshOnboarding(refs);
  });

  closeAllActionMenus(refs);
  closeSettingsModal(refs);
  wireSidebarResizer(refs);

  refs.settingsBtn.addEventListener('click', () => {
    openSettingsModal(refs);
  });
  refs.onboardingBtn.addEventListener('click', () => {
    startTour(refs);
  });
  refs.setupChecklistBtn.addEventListener('click', () => {
    closeSettingsModal(refs);
    openOnboardingModal(refs);
  });
  refs.clearAllDataBtn.addEventListener('click', () => {
    if (!startupFailed) return runDocumentMutation(refs, clearAllData);
    clearAllData().catch(error => {
      setStatusBanner(refs, `Couldn’t clear your data: ${error?.message || String(error)}`, 'error');
    });
  });
  refs.welcomeTourBtn.addEventListener('click', () => {
    setStoredWelcomeSeen(true);
    startTour(refs);
  });
  refs.welcomeSkipBtn.addEventListener('click', () => {
    completeWelcome(refs);
    refreshOnboarding(refs);
  });
  refs.welcomeCloseBtn.addEventListener('click', () => {
    completeWelcome(refs);
    refreshOnboarding(refs);
  });
  refs.welcomeModal.addEventListener('click', event => {
    if (event.target === refs.welcomeModal) {
      completeWelcome(refs);
      refreshOnboarding(refs);
    }
  });
  refs.themeToggleBtn.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    setStoredTheme(state.theme);
    applyTheme(refs, state.theme);
  });
  refs.settingsCloseBtn.addEventListener('click', () => {
    closeSettingsModal(refs);
  });
  refs.settingsBackdrop.addEventListener('click', () => {
    closeSettingsModal(refs);
  });
  refs.onboardingBackdrop.addEventListener('click', () => {
    closeOnboardingModal(refs, { dismiss: true });
  });
  refs.onboardingCloseBtn.addEventListener('click', () => {
    closeOnboardingModal(refs, { dismiss: true });
  });
  refs.onboardingDismissBtn.addEventListener('click', () => {
    closeOnboardingModal(refs, { dismiss: true });
  });
  refs.onboardingPillBtn.addEventListener('click', () => {
    state.onboarding.expanded = true;
    refreshOnboarding(refs);
  });
  refs.onboardingTourBtn.addEventListener('click', () => {
    startTour(refs);
  });
  refs.onboardingPrimaryBtn.addEventListener('click', () => {
    handleOnboardingPrimaryAction(refs);
  });
  refs.editJobMetaBtn.addEventListener('click', () => {
    const selectedJob = getSelectedJob();
    if (!selectedJob) return;
    state.jobNameEdits.set(selectedJob.id, {});
    renderUi(refs);
    refs.editJobCompanyInput.focus();
  });
  for (const [name, input] of [['company', refs.editJobCompanyInput], ['role', refs.editJobRoleInput]]) {
    input.addEventListener('input', () => {
      const edits = state.jobNameEdits.get(refs.jobMetaEditForm.dataset.jobId);
      if (edits) edits[name] = input.value;
    });
  }
  refs.jobMetaEditForm.addEventListener('submit', async event => {
    event.preventDefault();
    try { await saveSelectedJobMetadata(refs); }
    catch (error) { setStatusBanner(refs, `Couldn’t save this change: ${error?.message || String(error)}`, 'error'); }
  });
  refs.cancelJobMetaBtn.addEventListener('click', () => {
    cancelSelectedJobMetadataEdit(refs);
  });

  refs.runMenuBtn.addEventListener('click', event => {
    event.stopPropagation();
    toggleActionMenu(refs, 'run');
  });
  refs.downloadMenuBtn.addEventListener('click', event => {
    event.stopPropagation();
    toggleActionMenu(refs, 'download');
  });
  refs.runMenu.addEventListener('click', event => event.stopPropagation());
  refs.downloadMenu.addEventListener('click', event => event.stopPropagation());

  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest('.split-action')) {
      closeAllActionMenus(refs);
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      if (!refs.welcomeModal.hidden) {
        completeWelcome(refs);
        refreshOnboarding(refs);
      } else if (!refs.settingsModal.hidden) {
        closeSettingsModal(refs);
      } else if (!refs.runMenu.hidden || !refs.downloadMenu.hidden) {
        closeAllActionMenus(refs);
      } else if (!refs.onboardingModal.hidden && state.onboarding.expanded) {
        closeOnboardingModal(refs, { dismiss: true });
      }
    }
    if (!refs.welcomeModal.hidden && event.key === 'Tab') {
      const focusables = getFocusableChildren(refs.welcomeModal);
      if (focusables.length === 0) return;
      const current = document.activeElement;
      let next = focusables.indexOf(current);
      next = event.shiftKey ? next - 1 : next + 1;
      if (next < 0) next = focusables.length - 1;
      if (next >= focusables.length) next = 0;
      event.preventDefault();
      focusables[next].focus();
    }
  });

  refs.saveApiKeyBtn.addEventListener('click', async () => {
    const apiKey = refs.apiKeyInput.value.trim();
    apiValidationRequest += 1;
    state.isValidatingApiKey = false;
    clearStoredApiKeyValidation();
    setStoredApiKey(apiKey);
    const stored = getStoredApiKey() === apiKey;
    setStatusBanner(
      refs,
      !stored ? 'Your browser blocked saving this key, so you’ll need to enter it again next time.'
        : apiKey
          ? 'API key saved locally in this browser. Validating now...'
          : 'API key removed from local browser storage.',
      stored ? 'success' : 'warn'
    );
    renderUi(refs);
    if (apiKey) {
      await validateApiKeyInput(refs);
    }
  });
  refs.modelSelect.addEventListener('change', () => {
    state.promptSettings.model = normalizeGeminiModel(refs.modelSelect.value);
    setStoredPromptSettings(state.promptSettings);
    setStatusBanner(refs, `Model set to ${refs.modelSelect.options[refs.modelSelect.selectedIndex]?.text || refs.modelSelect.value}.`, 'info');
  });

  refs.directModeBtn.addEventListener('click', () => {
    state.editMode = 'direct';
    setStoredEditMode(state.editMode);
    setModeButtons(refs, state.editMode);
    setStatusBanner(refs, 'Direct edit mode enabled.', 'info');
  });

  refs.trackModeBtn.addEventListener('click', () => {
    state.editMode = 'track';
    setStoredEditMode(state.editMode);
    setModeButtons(refs, state.editMode);
    setStatusBanner(refs, 'Track changes mode enabled.', 'info');
  });

  refs.includeCommentsToggle.addEventListener('change', () => {
    state.includeComments = refs.includeCommentsToggle.checked;
    setStoredIncludeComments(state.includeComments);
    setStatusBanner(
      refs,
      state.includeComments
        ? 'Reviewer comments will be included in generated documents.'
        : 'Reviewer comments will be omitted from generated documents.',
      'info'
    );
  });

  wireDropZone(refs, 'baseDropZone', 'baseFileInput', async files => {
    await runDocumentMutation(refs, () => setBaseFile(refs, files[0]));
  });

  wireDropZone(refs, 'resumeDropZone', 'resumeFileInput', async files => {
    await runDocumentMutation(refs, () => setResumeFile(refs, files[0]));
  });

  wireDropZone(refs, 'samplesDropZone', 'sampleFilesInput', async files => {
    await runDocumentMutation(refs, () => addSampleFiles(refs, files));
  });

  refs.addJobBtn.addEventListener('click', async () => {
    if (!sessionReady) return;
    refs.addJobBtn.disabled = true;
    try {
      if (await flushEditorBeforeAction(refs)) await addSingleJobFromInputs(refs);
    } catch (error) {
      setStatusBanner(refs, `Couldn’t add this job: ${error?.message || String(error)}`, 'error');
    } finally { refs.addJobBtn.disabled = false; }
  });
  refs.clearSamplesBtn.addEventListener('click', () => runDocumentMutation(refs, () => removeBankFiles(refs)));
  refs.exportSamplesBtn.addEventListener('click', () => transferSamples(refs));
  refs.importSamplesBtn.addEventListener('click', () => refs.importSamplesInput.click());
  refs.importSamplesInput.addEventListener('change', () => {
    const file = refs.importSamplesInput.files[0];
    refs.importSamplesInput.value = '';
    if (file) runDocumentMutation(refs, () => transferSamples(refs, file));
  });
  refs.clearApplicationsBtn.addEventListener('click', () => runDocumentMutation(refs, () => clearTailoredApplications(refs)));
  refs.previewCoverLetterBtn.addEventListener('click', () => selectPreview(refs, null, 'coverLetter'));
  refs.previewQuestionsBtn.addEventListener('click', () => selectPreview(refs, null, 'questions'));
  refs.previewResumeBtn.addEventListener('click', () => {
    if (refs.previewResumeBtn.disabled) return;
    return selectPreview(refs, null, 'resume');
  });
  refs.acceptAllChangesBtn.addEventListener('click', () => {
    return runDocumentMutation(refs, () => acceptAllPreviewRedlines(refs));
  });
  if (refs.undoAcceptBtn) {
    refs.undoAcceptBtn.addEventListener('click', () => {
      return runDocumentMutation(refs, () => undoAcceptAllRedlines(refs));
    });
  }

  refs.jobList.addEventListener('click', async event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const actionButton = target.closest('[data-job-action]');
    if (actionButton) {
      const action = actionButton.getAttribute('data-job-action');
      const actionJobId = actionButton.getAttribute('data-job-id');
      if (action === 'remove' && actionJobId) {
        await runDocumentMutation(refs, () => removeTailoredApplicationById(refs, actionJobId));
      }
      if (action === 'retry' && actionJobId) {
        if (state.isRunning || pendingDocumentMutations || changingDocumentEditing) {
          // A toast leaves the progress strip in place.
          showToast(refs, state.isRunning ? 'Wait for generation to finish, then retry.'
            : 'Wait for the current document action to finish, then retry.', 'warn', 3600);
          return;
        }
        if (!await selectPreview(refs, actionJobId)) return;
        const job = state.jobs.find(item => item.id === actionJobId);
        if (job) await runGeneration(refs, { job });
      }
      return;
    }

    const card = target.closest('[data-job-id]');
    if (!card) return;

    const jobId = card.getAttribute('data-job-id');
    if (!jobId) return;

    await selectPreview(refs, jobId);
  });

  refs.runSelectedBtn.addEventListener('click', () => runGeneration(refs));
  refs.runAllBtn.addEventListener('click', async () => {
    closeAllActionMenus(refs);
    await runGeneration(refs, { batch: true });
  });
  refs.downloadBtn.addEventListener('click', () => downloadSelectedJob(refs));
  refs.downloadAllBtn.addEventListener('click', async () => {
    closeAllActionMenus(refs);
    await downloadAllJobs(refs);
  });

  let restoredSession;
  try {
    restoredSession = await restoreSessionState();
    await restoreQuestionDrafts();
    sessionReady = true;
    refs.previewQuestionsBtn.disabled = false;
  } catch (error) {
    startupFailed = true;
    setStatusBanner(refs, `Couldn’t load saved applications: ${error?.message || String(error)}`, 'error');
    refreshControls(refs);
    return;
  }
  renderUi(refs);
  if (restoredSession.restored) {
    if (!getStoredWelcomeSeen()) setStoredWelcomeSeen(true);
    setStatusBanner(
      refs,
      restoredSession.unreadable
        ? 'Restored previous session, but some documents couldn’t be read. Reload to try again.'
        : `Restored previous session (${restoredSession.jobCount} job${restoredSession.jobCount === 1 ? '' : 's'}).`,
      restoredSession.unreadable ? 'warn' : 'success'
    );
    await renderSelectedPreview(refs);
  } else {
    if (state.previewType !== 'questions') setStatusBanner(refs, 'Upload a base cover letter, then add one or more jobs.', 'info');
    await renderSelectedPreview(refs);
    if (!getStoredWelcomeSeen()) {
      openWelcomeModal(refs);
    }
  }
}

if (typeof document !== 'undefined') {
  init();
}
