import { getSettings, getMemories, sanitizeSettings, validateBaseUrl } from '../shared/storage.js';
import { selectMemories } from '../shared/memory.js';
import { buildMessages, buildGreetingMessages, buildCompanyMessages } from '../shared/prompt.js';
import { getGreetTemplate } from '../shared/greetTemplates.js';
import { redact } from '../shared/pii.js';
import { extractJsonValues } from '../shared/json.js';

const REQUEST_TIMEOUT_MS = 45000;
const RETRY_DELAY_MS = 700;

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener(async (command, tab) => {
    if (command !== 'run-primary' && command !== 'run-read') return;
    const action = command === 'run-primary' ? 'primary' : 'read';
    try {
      // 侧边栏已打开：直接让当前激活页签执行
      await chrome.runtime.sendMessage({ type: 'sidepanel-command', action });
      return;
    } catch {}
    // 侧边栏未打开：暂存命令，尝试打开后再执行（需浏览器允许由命令触发打开）
    try {
      await chrome.storage.session.set({ pendingSidepanelCommand: { action, at: Date.now() } });
      let winId = tab?.windowId;
      if (winId == null) {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        winId = active?.windowId;
      }
      let opened = false;
      if (winId != null && chrome.sidePanel?.open) {
        try {
          await chrome.sidePanel.open({ windowId: winId });
          opened = true;
        } catch {}
      }
      // 打开失败时清理暂存，避免之后手动打开侧边栏时突然执行旧命令
      if (!opened) await chrome.storage.session.remove('pendingSidepanelCommand');
    } catch {}
  });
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
  if (msg?.type === 'analyzeCompany') {
    handleAnalyzeCompany(msg)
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

  const payload = await requestJson(settings, messages, sessionId, {
    maxTokens: 1200,
    pick: pickCandidatePayload,
  });

  return {
    ok: true,
    candidates: payload.candidates,
    usedMemories: picked.map((m) => ({ id: m.id, content: m.content })),
    templateName: template && template.id !== 'auto' ? template.name : '',
  };
}

async function handleAnalyzeCompany({ company = {}, jobText = '', sessionId = '' } = {}) {
  const raw = String(company?.raw || '').trim();
  if (!raw) return { ok: false, error: '请先读取或粘贴公司资料' };

  const settings = await getSettings();
  if (!settings.apiKey) return { ok: false, error: '请先在“设置”中填写 API Key' };

  const name = String(company?.name || '').trim().slice(0, 100);
  const url = String(company?.url || '').trim().slice(0, 300);
  const job = String(jobText || '').trim().slice(0, 4000);

  const memories = await getMemories();
  const { picked } = selectMemories(memories, { contextText: [name, raw, job, '公司分析'].join('\n') });

  let messages = buildCompanyMessages({
    settings,
    memories: picked,
    company: { name, raw: raw.slice(0, 8000), url },
    jobText: job,
  });
  if (settings.redact) {
    messages = messages.map((m) => ({ ...m, content: redact(m.content) }));
  }

  const analysis = await requestJson(settings, messages, sessionId, {
    maxTokens: 2400,
    pick: pickCompanyPayload,
  });

  return {
    ok: true,
    analysis,
    usedMemories: picked.map((m) => ({ id: m.id, content: m.content })),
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

  const payload = await requestJson(settings, messages, sessionId, {
    maxTokens: 1600,
    pick: pickCandidatePayload,
  });

  return {
    ok: true,
    candidates: payload.candidates,
    memorySuggestions: payload.memorySuggestions,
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
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return { content: text, finishReason: String(choice?.finish_reason || '') };
}

async function callLLM(settings, messages, sessionId = '', { maxTokens = 1600, temperature } = {}) {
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
      const { content, finishReason } = extractMessageContent(data);
      if (!content.trim()) {
        lastError = new Error(finishReason === 'length' ? '模型输出被截断（达到 max_tokens 上限），请重试' : '模型返回了空内容，请重试');
        continue;
      }
      if (finishReason === 'length') {
        const err = new Error('模型输出被截断（达到 max_tokens 上限），请重试');
        err.truncated = true;
        throw err;
      }
      return content;
    } catch (e) {
      if (e?.fatal || e?.truncated) throw e;
      lastError = e instanceof Error ? e : new Error(String(e));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function formatReason(reason) {
  return `模型返回格式异常（${reason}），已自动重试仍失败，请再点一次或把温度调低`;
}

// 调用模型并容错解析 JSON：输出被截断时自动加倍 max_tokens 重试一次；
// 解析失败或缺少必要字段时自动重新请求一次。最终仍失败才报错。
async function requestJson(settings, messages, sessionId, { maxTokens = 1600, temperature, pick }) {
  let tokens = maxTokens;
  let lastReason = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const retryNote =
      attempt > 0
        ? {
            role: 'user',
            content: `【系统重试】上一次输出无法按要求解析（${lastReason || '格式异常'}）。请重新输出，只输出一个严格合法的 JSON 对象：不要 markdown 代码围栏或解释文字；字符串内部不要出现未转义的英文双引号（引用请改用「」或“”），不要有裸换行、注释或尾随逗号；字段名和结构必须与要求一致${
              lastReason === '输出过长被截断' ? '；内容尽量简洁，避免超出长度限制' : ''
            }。`,
          }
        : null;
    let requestMessages = messages;
    if (retryNote && messages.length) {
      // 并入最后一条消息而不是追加一条 user 消息，兼容要求角色交替的聊天模板
      requestMessages = messages.slice();
      const last = requestMessages[requestMessages.length - 1];
      requestMessages[requestMessages.length - 1] = { ...last, content: `${last.content}\n\n${retryNote.content}` };
    }
    let raw;
    try {
      raw = await callLLM(settings, requestMessages, sessionId, { maxTokens: tokens, temperature });
    } catch (e) {
      if (e?.truncated) {
        lastReason = '输出过长被截断';
        if (attempt === 0 && tokens < 4096) {
          tokens = Math.min(tokens * 2, 4096);
          continue;
        }
        break;
      }
      throw e;
    }

    const values = extractJsonValues(raw);
    if (values.length) {
      const picked = pick(values);
      if (picked?.ok) return picked.payload;
      lastReason = picked?.reason || '返回的 JSON 缺少必要字段';
    } else {
      lastReason = '模型输出不是合法 JSON';
    }
    console.warn('[BOSS 助手] 模型返回无法解析为预期 JSON：', lastReason, '原始输出片段：', raw.slice(0, 800));
    if (attempt === 0) await sleep(300);
  }
  throw new Error(formatReason(lastReason));
}

function pickCandidatePayload(values) {
  for (const value of values) {
    const rawList = Array.isArray(value) ? value : value?.candidates;
    const candidates = normalizeCandidates(rawList);
    if (candidates.length) {
      const memorySuggestions =
        value && typeof value === 'object' && !Array.isArray(value) ? normalizeSuggestions(value.memorySuggestions) : [];
      return { ok: true, payload: { candidates, memorySuggestions } };
    }
  }
  return { ok: false, reason: values.length ? '返回内容缺少 candidates 数组或候选为空' : '模型输出不是合法 JSON' };
}

function pickCompanyPayload(values) {
  for (const value of values) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const root = value.analysis && typeof value.analysis === 'object' && !Array.isArray(value.analysis) ? value.analysis : value;
    const analysis = normalizeCompanyAnalysis(root);
    if (analysis.summary || analysis.business || analysis.match || analysis.advice || analysis.pros.length || analysis.risks.length) {
      return { ok: true, payload: analysis };
    }
  }
  return { ok: false, reason: values.length ? '返回的 JSON 缺少公司分析字段' : '模型输出不是合法 JSON' };
}

function normalizeCandidates(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c) => c && (typeof c === 'string' || typeof c === 'object'))
    .map((c) => {
      if (typeof c === 'string') return { label: '候选', text: c.trim(), note: '' };
      const rawText = c.text ?? c.content ?? c.reply ?? '';
      return {
        label: String(c.label ?? '候选').trim().slice(0, 40) || '候选',
        text: String(rawText ?? '').trim(),
        note: String(c.note ?? '').trim().slice(0, 120),
      };
    })
    .filter((c) => c.text)
    .slice(0, 3);
}

function normalizeStringList(value, maxItems, maxLen) {
  const arr = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return arr
    .map((x) => (typeof x === 'string' ? x.trim() : ''))
    .filter(Boolean)
    .map((x) => x.slice(0, maxLen))
    .slice(0, maxItems);
}

function normalizeCompanyAnalysis(value) {
  const src = value && typeof value === 'object' ? value : {};
  const levelMap = { low: 'low', medium: 'medium', high: 'high', 低: 'low', 中: 'medium', 高: 'high' };
  const riskLevel = levelMap[String(src.riskLevel ?? '').trim().toLowerCase()] || '';
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return {
    riskLevel,
    riskNote: str(src.riskNote, 200),
    summary: str(src.summary, 300),
    business: str(src.business, 400),
    match: str(src.match, 500),
    pros: normalizeStringList(src.pros, 4, 200),
    risks: normalizeStringList(src.risks, 4, 300),
    verify: normalizeStringList(src.verify, 4, 300),
    questions: normalizeStringList(src.questions, 5, 300),
    advice: str(src.advice, 400),
  };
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
