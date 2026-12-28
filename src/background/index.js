import { getSettings, getMemories, sanitizeSettings, validateBaseUrl } from '../shared/storage.js';
import { selectMemories } from '../shared/memory.js';
import { buildMessages, buildGreetingMessages } from '../shared/prompt.js';
import { getGreetTemplate } from '../shared/greetTemplates.js';
import { redact } from '../shared/pii.js';

const REQUEST_TIMEOUT_MS = 45000;
const RETRY_DELAY_MS = 700;

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'generate') {
    handleGenerate(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === 'greet') {
    handleGreet(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  if (msg?.type === 'test') {
    handleTest(msg.settings)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e?.message || String(e) }));
    return true;
  }
  return false;
});

async function handleTest(rawSettings) {
  const settings = sanitizeSettings(rawSettings || {});
  if (!settings.apiKey) return { ok: false, error: '请先填写 API Key' };
  const raw = await callLLM(
    settings,
    [
      { role: 'system', content: '你是连接测试助手，收到消息后只回复 OK。' },
      { role: 'user', content: '请回复 OK' },
    ],
    'connection-test',
    { maxTokens: 64, temperature: 0 }
  );
  return { ok: true, reply: raw.trim().slice(0, 60) || 'OK' };
}

async function handleGreet({ jobText = '', highlight = '', sessionId = '', templateId = 'auto' } = {}) {
  const job = String(jobText || '');
  if (!job.trim()) return { ok: false, error: '请先填写职位描述' };

  const settings = await getSettings();
  if (!settings.apiKey) return { ok: false, error: '请先在“设置”中填写 API Key' };

  const template = getGreetTemplate(templateId);
  const memories = await getMemories();
  const { picked } = selectMemories(memories, { contextText: [job, highlight, template?.name || ''].join('\n') });

  let messages = buildGreetingMessages({ settings, memories: picked, jobText: job, highlight: String(highlight || ''), template });
  if (settings.redact) {
    messages = messages.map((m) => ({ ...m, content: redact(m.content) }));
  }

  const raw = await callLLM(settings, messages, sessionId, { maxTokens: 900 });
  const parsed = parseJSON(raw);
  const candidates = normalizeCandidates(parsed.candidates);
  if (!candidates.length) return { ok: false, error: '模型返回格式异常，请重试' };

  return {
    ok: true,
    candidates,
    usedMemories: picked.map((m) => ({ id: m.id, content: m.content })),
    templateName: template && template.id !== 'auto' ? template.name : '',
  };
}

async function handleGenerate({ conversation, jobText = '', sessionId = '' } = {}) {
  if (!Array.isArray(conversation)) return { ok: false, error: '没有可用的对话内容' };
  const safeConversation = conversation
    .filter((m) => m && String(m.text ?? '').trim())
    .map((m) => ({ role: m.role === 'me' ? 'me' : 'them', text: String(m.text).trim() }));
  if (!safeConversation.length) return { ok: false, error: '没有可用的对话内容' };

  const settings = await getSettings();
  if (!settings.apiKey) return { ok: false, error: '请先在“设置”中填写 API Key' };

  const job = String(jobText || '');
  const memories = await getMemories();
  const contextText = safeConversation.map((m) => m.text).join('\n') + '\n' + job;
  const { picked } = selectMemories(memories, { contextText });

  let messages = buildMessages({
    settings,
    memories: picked,
    jobText: job,
    conversation: safeConversation.slice(-10),
  });
  if (settings.redact) {
    messages = messages.map((m) => ({ ...m, content: redact(m.content) }));
  }

  const raw = await callLLM(settings, messages, sessionId, { maxTokens: 1200 });
  const parsed = parseJSON(raw);
  const candidates = normalizeCandidates(parsed.candidates);
  if (!candidates.length) return { ok: false, error: '模型返回格式异常，请重试' };

  return {
    ok: true,
    candidates,
    memorySuggestions: normalizeSuggestions(parsed.memorySuggestions),
    usedMemories: picked.map((m) => ({ id: m.id, content: m.content })),
  };
}

function fatal(message) {
  return Object.assign(new Error(message), { fatal: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readErrorDetail(resp) {
  try {
    const text = await resp.text();
    if (!text) return '';
    try {
      const data = JSON.parse(text);
      const msg = data?.error?.message || data?.message || (typeof data?.error === 'string' ? data.error : '');
      if (msg) return String(msg).slice(0, 200);
    } catch {}
    return text.replace(/\s+/g, ' ').slice(0, 200);
  } catch {
    return '';
  }
}

function extractMessageContent(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

async function callLLM(settings, messages, sessionId = '', { maxTokens = 1200, temperature } = {}) {
  const checked = validateBaseUrl(settings.baseUrl);
  if (!checked.ok) throw fatal(`Base URL 配置有误：${checked.error}`);
  const baseUrl = checked.url;

  let host = '';
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    throw fatal(`Base URL 格式不正确：${settings.baseUrl}`);
  }
  const url = baseUrl + '/chat/completions';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${settings.apiKey}`,
  };
  // OpenCode Go 要求带上稳定的会话 ID，用于路由与提示缓存
  if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
    headers['x-opencode-session'] = sessionId || crypto.randomUUID();
  }

  const body = JSON.stringify({
    model: settings.model,
    messages,
    temperature: temperature ?? Number(settings.temperature),
    max_tokens: maxTokens,
    stream: false,
  });

  let lastError = new Error('模型服务暂时不可用，请稍后重试');

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAY_MS * attempt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      let resp;
      try {
        resp = await fetch(url, { method: 'POST', signal: controller.signal, headers, body });
      } catch (e) {
        lastError = e?.name === 'AbortError'
          ? new Error('请求超时，请重试')
          : new Error(`网络错误：${e?.message || e}。请检查 Base URL 是否正确（当前请求 ${url}）、该域名是否已在设置中授权，以及网络/代理是否可达。`);
        continue;
      }

      if (resp.status === 401) throw fatal('API Key 无效（401），请检查设置中的 API Key');
      if (resp.status === 403) {
        const detail = await readErrorDetail(resp);
        throw fatal(`无权调用该模型（403）${detail ? '：' + detail : '，请确认 OpenCode Go 订阅有效且密钥有权限'}`);
      }
      if (resp.status === 429) {
        const detail = await readErrorDetail(resp);
        throw fatal(`请求过于频繁或额度不足（429）${detail ? '：' + detail : ''}`);
      }
      if (!resp.ok) {
        const detail = await readErrorDetail(resp);
        const msg = `模型服务错误（${resp.status}）${detail ? '：' + detail : ''}`;
        if (resp.status === 400 || resp.status === 404 || resp.status === 422) {
          throw fatal(msg + '（请检查模型名是否正确）');
        }
        lastError = new Error(msg);
        continue;
      }

      let data;
      try {
        data = await resp.json();
      } catch {
        lastError = new Error('模型返回的不是有效 JSON，请重试');
        continue;
      }
      const content = extractMessageContent(data);
      if (!content.trim()) {
        lastError = new Error('模型返回了空内容，请重试');
        continue;
      }
      return content;
    } catch (e) {
      if (e?.fatal) throw e;
      lastError = e instanceof Error ? e : new Error(String(e));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function extractJsonObjects(text) {
  const out = [];
  const sources = [String(text || '')];
  for (const m of String(text || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    sources.push(m[1]);
  }
  for (const src of sources) {
    const s = String(src || '');
    const start = s.indexOf('{');
    if (start < 0) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          out.push(s.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return out;
}

function parseJSON(text) {
  for (const candidate of extractJsonObjects(text)) {
    try {
      const obj = JSON.parse(candidate);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
  }
  throw new Error('模型返回格式异常，请重试');
}

function normalizeCandidates(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c) => c && typeof c === 'object')
    .map((c) => ({
      label: String(c.label ?? '候选').trim().slice(0, 40) || '候选',
      text: String(c.text ?? '').trim(),
      note: String(c.note ?? '').trim().slice(0, 120),
    }))
    .filter((c) => c.text)
    .slice(0, 3);
}

function normalizeSuggestions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((s) => s && typeof s === 'object' && String(s.content ?? '').trim())
    .map((s) => ({
      category: String(s.category || 'other').trim().toLowerCase().slice(0, 20),
      content: String(s.content).trim().slice(0, 80),
      tags: Array.isArray(s.tags)
        ? s.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 10)
        : [],
    }))
    .slice(0, 2);
}
