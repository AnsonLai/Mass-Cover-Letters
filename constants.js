export const APP_VERSION = '2026-03-18-cover-letter-v1';

export const JOB_STATUS_LABELS = {
  queued: 'Queued',
  preparing: 'Preparing',
  tailoring: 'Tailoring',
  applying: 'Applying',
  done: 'Done',
  partial: 'Partial',
  failed: 'Failed',
  retry: 'Retry'
};

export const STORAGE_KEYS = {
  GEMINI_API_KEY: 'coverLetterAi.geminiApiKey',
  PROMPT_SETTINGS: 'coverLetterAi.promptSettings',
  EDIT_MODE: 'coverLetterAi.editMode',
  INCLUDE_COMMENTS: 'coverLetterAi.includeComments',
  THEME: 'coverLetterAi.theme',
  API_KEY_VALIDATION: 'coverLetterAi.apiKeyValidation',
  ONBOARDING_DISMISSED: 'coverLetterAi.onboardingDismissed',
  TOUR_STATE: 'coverLetterAi.tourState',
  WELCOME_SEEN: 'coverLetterAi.welcomeSeen',
  SIDEBAR_WIDTH: 'coverLetterAi.sidebarWidth'
};

export const GEMINI_MODEL_OPTIONS = [
  { value: 'gemini-4-neon', label: 'Gemini 4 Neon (Most Capable / Expensive)' },
  { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Default)' },
  { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Slightly Cheaper)' },
  { value: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (Cheapest)' }
];

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

export const ALLOWED_HIGHLIGHT_COLORS = ['yellow', 'green', 'cyan', 'magenta', 'blue', 'red'];

export const OPERATION_BATCH_SIZE = 3;
export const REDLINE_CAP = 12;
export const MAX_BASE_LETTER_CHARS = 24000;
export const MAX_CONTEXT_CHARS = 54000;
export const MAX_JOB_DESCRIPTION_CHARS = 24000;
export const MAX_PROMPT_GUIDANCE_CHARS = 4000;
