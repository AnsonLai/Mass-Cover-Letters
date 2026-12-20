import { JOB_STATUS_LABELS } from './constants.js';

let toastHideTimer = null;

function getById(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required element: #${id}`);
  return node;
}

export function getStatusLabel(status) {
  const value = String(status || '').trim().toLowerCase();
  if (!value) return 'Unknown';
  return JOB_STATUS_LABELS[value] || value[0].toUpperCase() + value.slice(1);
}

export function formatJobDisplayName(job) {
  const company = String(job?.company || '').trim();
  const role = String(job?.role || '').trim();

  if (company && role) return `${company} - ${role}`;
  return company || role || 'Untitled Job';
}

export function getUiRefs() {
  return {
    onboardingBtn: getById('onboardingBtn'),
    setupChecklistBtn: getById('setupChecklistBtn'),
    clearAllDataBtn: getById('clearAllDataBtn'),
    welcomeModal: getById('welcomeModal'),
    welcomeCloseBtn: getById('welcomeCloseBtn'),
    welcomeTourBtn: getById('welcomeTourBtn'),
    welcomeSkipBtn: getById('welcomeSkipBtn'),
    themeToggleBtn: getById('themeToggleBtn'),
    settingsBtn: getById('settingsBtn'),
    settingsModal: getById('settingsModal'),
    settingsBackdrop: getById('settingsBackdrop'),
    settingsCloseBtn: getById('settingsCloseBtn'),
    apiKeyInput: getById('apiKeyInput'),
    saveApiKeyBtn: getById('saveApiKeyBtn'),
    apiKeyValidationChip: getById('apiKeyValidationChip'),
    modelSelect: getById('modelSelect'),
    promptGuidanceInput: getById('promptGuidanceInput'),
    directModeBtn: getById('directModeBtn'),
    trackModeBtn: getById('trackModeBtn'),
    includeCommentsToggle: getById('includeCommentsToggle'),
    runSelectedBtn: getById('runSelectedBtn'),
    runMenuBtn: getById('runMenuBtn'),
    runMenu: getById('runMenu'),
    runAllBtn: getById('runAllBtn'),
    workspace: getById('workspace'),
    sidebar: getById('sidebar'),
    questionSetupBtn: getById('questionSetupBtn'),
    sidebarResizeHandle: getById('sidebarResizeHandle'),
    downloadBtn: getById('downloadBtn'),
    downloadMenuBtn: getById('downloadMenuBtn'),
    downloadMenu: getById('downloadMenu'),
    downloadAllBtn: getById('downloadAllBtn'),
    sourcePanel: getById('sourcePanel'),
    baseDropZone: getById('baseDropZone'),
    baseFileInput: getById('baseFileInput'),
    baseFileMeta: getById('baseFileMeta'),
    resumeDropZone: getById('resumeDropZone'),
    resumeFileInput: getById('resumeFileInput'),
    resumeFileMeta: getById('resumeFileMeta'),
    samplesDropZone: getById('samplesDropZone'),
    experienceBank: getById('experienceBank'),
    bankBackup: getById('experienceBank').querySelector('.sample-backup summary'),
    bankFiles: getById('bankFiles'),
    sampleFilesInput: getById('sampleFilesInput'),
    samplesFileMeta: getById('samplesFileMeta'),
    clearSamplesBtn: getById('clearSamplesBtn'),
    savedAnswersPanel: getById('savedAnswersPanel'),
    exportSamplesBtn: getById('exportSamplesBtn'),
    importSamplesBtn: getById('importSamplesBtn'),
    importSamplesInput: getById('importSamplesInput'),
    sampleBackupStatus: getById('sampleBackupStatus'),
    jobInputPanel: getById('jobInputPanel'),
    jobCompanyInput: getById('jobCompanyInput'),
    jobRoleInput: getById('jobRoleInput'),
    jobDescriptionInput: getById('jobDescriptionInput'),
    addJobBtn: getById('addJobBtn'),
    queueMeta: getById('queueMeta'),
    jobList: getById('jobList'),
    clearApplicationsBtn: getById('clearApplicationsBtn'),
    statusBanner: getById('statusBanner'),
    selectedJobTitle: getById('selectedJobTitle'),
    selectedJobMeta: getById('selectedJobMeta'),
    selectedJobDisplay: getById('selectedJobDisplay'),
    editJobMetaBtn: getById('editJobMetaBtn'),
    jobMetaEditForm: getById('jobMetaEditForm'),
    editJobCompanyInput: getById('editJobCompanyInput'),
    editJobRoleInput: getById('editJobRoleInput'),
    saveJobMetaBtn: getById('saveJobMetaBtn'),
    cancelJobMetaBtn: getById('cancelJobMetaBtn'),
    recommendationCard: getById('recommendationCard'),
    recommendationText: getById('recommendationText'),
    editDiagnostics: getById('editDiagnostics'),
    editDiagnosticsText: getById('editDiagnosticsText'),
    previewTitle: getById('previewTitle'),
    previewModeChip: getById('previewModeChip'),
    previewCoverLetterBtn: getById('previewCoverLetterBtn'),
    previewResumeBtn: getById('previewResumeBtn'),
    previewQuestionsBtn: getById('previewQuestionsBtn'),
    questionsPanel: getById('questionsPanel'),
    questionsTemplate: getById('questionsTemplate'),
    acceptAllChangesBtn: getById('acceptAllChangesBtn'),
    undoAcceptBtn: getById('undoAcceptBtn'),
    previewStatus: getById('previewStatus'),
    previewHost: getById('previewHost'),
    onboardingModal: getById('onboardingModal'),
    onboardingPillBtn: getById('onboardingPillBtn'),
    onboardingProgressText: getById('onboardingProgressText'),
    onboardingTourBtn: getById('onboardingTourBtn'),
    onboardingBackdrop: getById('onboardingBackdrop'),
    onboardingCloseBtn: getById('onboardingCloseBtn'),
    onboardingDismissBtn: getById('onboardingDismissBtn'),
    onboardingPrimaryBtn: getById('onboardingPrimaryBtn'),
    onboardingHint: getById('onboardingHint'),
    onboardingStepApi: getById('onboardingStepApi'),
    onboardingStepApiStatus: getById('onboardingStepApiStatus'),
    onboardingStepDocs: getById('onboardingStepDocs'),
    onboardingStepDocsStatus: getById('onboardingStepDocsStatus'),
    onboardingStepJob: getById('onboardingStepJob'),
    onboardingStepJobStatus: getById('onboardingStepJobStatus'),
    onboardingStepGenerate: getById('onboardingStepGenerate'),
    onboardingStepGenerateStatus: getById('onboardingStepGenerateStatus'),
    toastHost: getById('toastHost')
  };
}

export function setDropZoneActive(refs, key, active) {
  refs[key].classList.toggle('active', Boolean(active));
}

export function setStatusBanner(refs, message, level = 'info') {
  // While a run shows its progress here, other messages appear only as toasts.
  if (!refs.statusBanner.classList.contains('status-progress-strip')) {
    refs.statusBanner.textContent = String(message || '');
    refs.statusBanner.dataset.level = level;
    refs.statusBanner.hidden = true;
  }

  const durationByLevel = {
    info: 1800,
    success: 2600,
    warn: 3600,
    error: 5000
  };
  showToast(refs, message, level, durationByLevel[level] ?? 2600);
}

export function showProgressStrip(refs, { label, completed, total } = {}) {
  const safeTotal = Math.max(1, Number(total || 1));
  const safeCompleted = Math.max(0, Math.min(safeTotal, Number(completed || 0)));
  refs.statusBanner.hidden = false;
  refs.statusBanner.dataset.level = 'info';
  refs.statusBanner.classList.add('status-progress-strip');
  refs.statusBanner.innerHTML = '';

  const spinner = document.createElement('span');
  spinner.className = 'progress-spinner';
  spinner.setAttribute('aria-hidden', 'true');

  const text = document.createElement('span');
  text.className = 'progress-strip-label';
  text.textContent = String(label || 'Working...');

  const bar = document.createElement('span');
  bar.className = 'progress-strip-bar';
  const fill = document.createElement('span');
  fill.style.width = `${Math.round((safeCompleted / safeTotal) * 100)}%`;
  bar.appendChild(fill);

  refs.statusBanner.append(spinner, text, bar);
}

export function hideProgressStrip(refs) {
  refs.statusBanner.classList.remove('status-progress-strip');
  refs.statusBanner.hidden = true;
  refs.statusBanner.textContent = '';
}

export function setPreviewStatus(refs, message, level = 'info') {
  refs.previewStatus.textContent = String(message || '');
  refs.previewStatus.dataset.level = level;
}

export function showToast(refs, message, level = 'info', durationMs = 3200) {
  const host = refs?.toastHost;
  if (!host) return;

  host.textContent = String(message || '');
  host.dataset.level = level;
  host.classList.add('visible');

  if (toastHideTimer) {
    clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }

  // Long messages, such as skipped files with reasons, need longer to read.
  const timeout = durationMs > 0 ? Math.max(durationMs, Math.min(host.textContent.length * 60, 15000)) : durationMs;
  if (!Number.isFinite(timeout) || timeout <= 0) return;

  toastHideTimer = setTimeout(() => {
    host.classList.remove('visible');
    toastHideTimer = null;
  }, timeout);
}

export function setModeButtons(refs, mode) {
  const isTrack = mode === 'track';
  refs.directModeBtn.classList.toggle('active', !isTrack);
  refs.trackModeBtn.classList.toggle('active', isTrack);
}

export function setPreviewTypeButtons(refs, previewType) {
  const questions = previewType === 'questions';
  if (questions && refs.questionsPanel.hidden) {
    refs.questionSetupBtn.setAttribute('aria-expanded', 'false');
    if (refs.toastHost.dataset.level === 'info') refs.toastHost.classList.remove('visible');
  }
  for (const [type, button] of Object.entries({
    coverLetter: refs.previewCoverLetterBtn, resume: refs.previewResumeBtn, questions: refs.previewQuestionsBtn
  })) {
    button.classList.toggle('active', previewType === type);
    button.setAttribute('aria-pressed', String(previewType === type));
  }
  refs.questionsPanel.hidden = !questions;
  refs.previewHost.hidden = questions;
  refs.previewTitle.textContent = questions ? 'Draft Answers' : previewType === 'resume' ? 'Resume Preview' : 'Cover Letter Preview';
}

export function renderJobList(refs, jobs, selectedJobId) {
  const rows = Array.isArray(jobs) ? jobs : [];
  refs.jobList.replaceChildren();
  refs.queueMeta.textContent = `${rows.length} job${rows.length === 1 ? '' : 's'}`;

  if (rows.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'job-list-empty';
    empty.textContent = 'No jobs yet — add a job description to get started.';
    refs.jobList.appendChild(empty);
    return;
  }

  for (const job of rows) {
    const card = document.createElement('div');
    card.className = 'job-item';
    const normalizedStatus = String(job.status || 'queued').trim().toLowerCase();
    if (normalizedStatus === 'failed' && job.recommendation) {
      card.title = String(job.recommendation);
    }

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'job-item-main';
    main.dataset.jobId = job.id;

    const title = document.createElement('p');
    title.className = 'job-item-title';
    const company = String(job.company || '').trim();
    const role = String(job.role || '').trim();
    const description = String(job.description || '').replace(/\s+/g, ' ').trim();
    title.textContent = company || role || 'Untitled job';
    if (!company && !role) title.classList.add('is-placeholder');
    main.appendChild(title);

    const sub = document.createElement('p');
    sub.className = 'job-item-sub';
    sub.textContent = company && role
      ? role
      : (!company && !role ? (description.length > 60 ? `${description.slice(0, 57)}...` : description || 'No description yet') : '');
    if (!company && !role) sub.classList.add('is-placeholder');
    main.appendChild(sub);

    const status = document.createElement('p');
    const isCompletedLike = normalizedStatus === 'done' || normalizedStatus === 'partial';
    const statusClass = isCompletedLike ? 'done' : normalizedStatus;
    if (isCompletedLike) card.classList.add('is-complete');
    if (job.id === selectedJobId) card.classList.add('active');
    status.className = `job-item-status ${statusClass}`;
    status.textContent = isCompletedLike ? 'Completed' : getStatusLabel(normalizedStatus);
    main.appendChild(status);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'job-item-remove';
    removeBtn.dataset.jobAction = 'remove';
    removeBtn.dataset.jobId = job.id;
    removeBtn.setAttribute('aria-label', `Remove ${formatJobDisplayName(job)}`);
    removeBtn.title = 'Remove';
    removeBtn.textContent = '\u00d7';

    card.appendChild(main);
    if (normalizedStatus === 'failed') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'secondary-btn job-item-retry';
      retryBtn.dataset.jobAction = 'retry';
      retryBtn.dataset.jobId = job.id;
      retryBtn.textContent = 'Retry';
      card.appendChild(retryBtn);
    }
    card.appendChild(removeBtn);
    refs.jobList.appendChild(card);
  }
}

export function setActionEnabled(refs, key, enabled) {
  refs[key].disabled = !enabled;
}

export function getReportableEditWarnings(job) {
  return (Array.isArray(job?.applyWarnings) ? job.applyWarnings : [])
    .filter(Boolean)
    // This is a safe fallback in replacement grouping, not a failed edit.
    .filter(message => !/(?:^|:\s*)PAIRING_SKIPPED_STRUCTURAL_BOUNDARY\s*$/.test(String(message)));
}

export function getEditFeedback(job) {
  const failures = Array.isArray(job?.failedOperations) ? job.failedOperations.filter(Boolean) : [];
  const warnings = getReportableEditWarnings(job);
  const validationError = String(job?.validationError || '').trim();
  const messages = [];
  if (job?.lastAttemptError) {
    messages.push(['done', 'partial'].includes(job.status)
      ? 'The latest generation attempt failed. The previous saved documents are available to review and export.'
      : 'Generation failed. Retry when the issue is resolved.');
  }
  if (failures.length) messages.push(`${failures.length} edit${failures.length === 1 ? '' : 's'} could not be applied. Review the document before exporting.`);
  if (validationError) messages.push('The document needs a compatibility review before exporting. Check the preview and technical details below.');
  if (warnings.length) messages.push('Some edits need a closer look. Review the document before exporting; technical details are available below.');
  const details = [];
  if (job?.lastAttemptError) details.push(`Latest generation attempt:\n${job.lastAttemptError}`);
  if (failures.length) details.push(`Edits not applied:\n- ${failures.join('\n- ')}`);
  if (validationError) details.push(`Document validation:\n${validationError}`);
  if (warnings.length) details.push(`Edit warnings:\n- ${warnings.join('\n- ')}`);
  return { messages, details: details.join('\n\n') };
}

export function renderSelectedJob(refs, job, options = {}) {
  // Names typed but not saved yet. Present only while this job's form is open.
  const typed = options?.nameEdits;
  const editing = Boolean(typed);
  if (!job) {
    refs.selectedJobDisplay.hidden = false;
    refs.jobMetaEditForm.hidden = true;
    refs.editJobMetaBtn.hidden = true;
    refs.selectedJobTitle.textContent = options.questions ? 'Application Questions' : 'No Job Selected';
    refs.selectedJobMeta.textContent = 'Add a job description to begin tailoring.';
    if (options.questions) {
      refs.selectedJobMeta.textContent = options.sourceCount
        ? 'Your documents are ready. You can add a job description for more tailored answers.'
        : 'Upload a resume, cover letter or Experience Bank file. A job description is optional.';
    }
    refs.recommendationCard.hidden = true;
    refs.recommendationCard.open = false;
    refs.recommendationText.textContent = '';
    if (refs.editDiagnostics) refs.editDiagnostics.hidden = true;
    if (refs.editDiagnosticsText) refs.editDiagnosticsText.textContent = '';
    return;
  }

  const failedCount = Number(job.failedOperationCount || 0);

  // Fill the form when it opens. Later renders must not replace what is being typed,
  // but a field the user has not touched follows the job. `defaultValue` is what was filled in.
  const openingForm = editing && (refs.jobMetaEditForm.hidden || refs.jobMetaEditForm.dataset.jobId !== job.id);
  refs.editJobMetaBtn.hidden = false;
  refs.selectedJobDisplay.hidden = editing;
  refs.jobMetaEditForm.hidden = !editing;
  if (editing) {
    refs.jobMetaEditForm.dataset.jobId = job.id;
    for (const [input, name, edit] of [
      [refs.editJobCompanyInput, job.company, typed.company], [refs.editJobRoleInput, job.role, typed.role]
    ]) {
      const untouched = input.value === input.defaultValue && input !== document.activeElement;
      if (openingForm || untouched) input.value = input.defaultValue = String(name || '');
      if (openingForm && edit !== undefined) input.value = edit;
    }
  }

  refs.selectedJobTitle.textContent = formatJobDisplayName(job);
  refs.selectedJobMeta.textContent = options.questions ? 'Answers will use this job description for context.' : [
    `${job.operationCount || 0} total operation${job.operationCount === 1 ? '' : 's'}`,
    `${job.coverLetterOperationCount || 0} cover letter`,
    `${job.resumeOperationCount || 0} resume`,
    failedCount > 0 ? `${failedCount} not applied` : ''
  ].filter(Boolean).join(' • ');

  const recommendation = String(job.recommendation || '').trim();
  if (refs.recommendationCard.dataset.jobId !== job.id) refs.recommendationCard.open = false;
  refs.recommendationCard.dataset.jobId = job.id;
  const feedback = getEditFeedback(job);

  const lines = [];
  if (recommendation) lines.push(recommendation);
  lines.push(...feedback.messages);
  if (refs.editDiagnostics) {
    // Close diagnostics on job changes; preserve the user's choice during rerenders.
    if (refs.editDiagnostics.dataset.jobId !== job.id) refs.editDiagnostics.open = false;
    refs.editDiagnostics.dataset.jobId = job.id;
    refs.editDiagnostics.hidden = !feedback.details;
  }
  if (refs.editDiagnosticsText) refs.editDiagnosticsText.textContent = feedback.details;

  // Preserve the line breaks used above regardless of stylesheet defaults.
  refs.recommendationText.style.whiteSpace = 'pre-wrap';
  refs.recommendationCard.hidden = lines.length === 0;
  refs.recommendationText.textContent = lines.join('\n\n');
}

export function setPreviewModeChip(refs, job) {
  const hasResult = Boolean(job && ['done', 'partial'].includes(String(job.status || '')));
  refs.previewModeChip.hidden = !hasResult;
  if (!hasResult) {
    refs.previewModeChip.textContent = '';
    return;
  }
  const isDirect = String(job.generatedMode || 'track') === 'direct';
  refs.previewModeChip.textContent = isDirect ? 'Direct Edits' : 'Track Changes';
  refs.previewModeChip.dataset.mode = isDirect ? 'direct' : 'track';
}
