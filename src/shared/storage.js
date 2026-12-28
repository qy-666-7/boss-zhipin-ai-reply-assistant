export const OPENCODE_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
export const OPENCODE_DEFAULT_MODEL = 'deepseek-v4.1-flash';

export const TEMPERATURE_RANGE = { min: 0, max: 2 };
export const MAX_CHARS_RANGE = { min: 20, max: 200 };

export const DEFAULT_SETTINGS = {
  apiKey: '',
  baseUrl: OPENCODE_BASE_URL,
  model: OPENCODE_DEFAULT_MODEL,
  temperature: 0.8,
  maxChars: 80,
  redact: true,
  profile: '',
  styleSamples: '',
  bannedTopics: '不承诺具体薪资',
};

export function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// 校验并规范化 Base URL：非本机地址必须使用 https，且不能内嵌账号密码
export function validateBaseUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) s = OPENCODE_BASE_URL;
  // 只有完全没写协议时才补 https://；显式写了 ftp:// 等其他协议的直接拒绝
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) s = 'https://' + s;
  let url;
  try {
    url = new URL(s);
  } catch {
    return { ok: false, error: 'Base URL 格式不正确' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, error: 'Base URL 只支持 http / https' };
  }
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname)) {
    return { ok: false, error: '除 localhost 外，Base URL 必须使用 https://' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Base URL 不能包含用户名或密码' };
  }
  return { ok: true, url: s.replace(/\/+$/, '') };
}

export function normalizeBaseUrl(raw) {
  const checked = validateBaseUrl(raw);
  return checked.ok ? checked.url : String(raw || '').trim().replace(/\/+$/, '') || OPENCODE_BASE_URL;
}

export function sanitizeSettings(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  merged.apiKey = String(merged.apiKey || '').trim();
  merged.baseUrl = normalizeBaseUrl(merged.baseUrl);
  merged.model = String(merged.model || '').trim() || OPENCODE_DEFAULT_MODEL;
  merged.temperature = clampNumber(merged.temperature, TEMPERATURE_RANGE.min, TEMPERATURE_RANGE.max, DEFAULT_SETTINGS.temperature);
  merged.maxChars = Math.round(clampNumber(merged.maxChars, MAX_CHARS_RANGE.min, MAX_CHARS_RANGE.max, DEFAULT_SETTINGS.maxChars));
  merged.redact = merged.redact !== false;
  merged.profile = String(merged.profile || '');
  merged.styleSamples = String(merged.styleSamples || '');
  merged.bannedTopics = String(merged.bannedTopics ?? DEFAULT_SETTINGS.bannedTopics);
  return merged;
}

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return sanitizeSettings(settings);
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings: sanitizeSettings(settings) });
}

export async function getMemories() {
  const { memories } = await chrome.storage.local.get('memories');
  return Array.isArray(memories) ? memories : [];
}

export async function saveMemories(memories) {
  await chrome.storage.local.set({ memories });
}

export async function getSavedJob() {
  const { savedJob } = await chrome.storage.local.get('savedJob');
  return savedJob?.text ? savedJob : null;
}

export async function saveJob({ title = '', company = '', salary = '', text = '' }) {
  const savedJob = {
    title: String(title).trim(),
    company: String(company).trim(),
    salary: String(salary).trim(),
    text: String(text).trim(),
    updatedAt: Date.now(),
  };
  await chrome.storage.local.set({ savedJob });
  return savedJob;
}

export async function clearJob() {
  await chrome.storage.local.remove('savedJob');
}
