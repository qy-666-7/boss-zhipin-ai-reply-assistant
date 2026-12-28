import {
  getSettings,
  saveSettings,
  getMemories,
  saveMemories,
  getSavedJob,
  saveJob,
  clearJob,
  OPENCODE_BASE_URL,
  OPENCODE_DEFAULT_MODEL,
  validateBaseUrl,
  sanitizeSettings,
  clampNumber,
  TEMPERATURE_RANGE,
  MAX_CHARS_RANGE,
} from '../shared/storage.js';
import { newMemory, findSimilar, normTags, CATEGORY_LABELS, PRIORITY_LABELS } from '../shared/memory.js';
import { GREET_TEMPLATES, DEFAULT_GREET_TEMPLATE_ID, getGreetTemplate } from '../shared/greetTemplates.js';
import { hasSensitive } from '../shared/pii.js';

const $ = (sel) => document.querySelector(sel);
const state = {
  conversation: [],
  candidates: [],
  suggestions: [],
  editingId: null,
  savedJob: null,
  jobMeta: null,
  sessionId: '',
  company: null,
  companyAnalysis: null,
  companyJobAuto: true,
};
const SETTING_FIELDS = ['apiKey', 'baseUrl', 'model', 'temperature', 'maxChars', 'profile', 'styleSamples', 'bannedTopics'];
const TAB_ORDER = ['chat', 'greet', 'company', 'memory', 'settings'];
let appReady = false;
const commandQueue = [];

document.querySelectorAll('.tabs button').forEach((btn) => btn.addEventListener('click', () => showTab(btn.dataset.tab)));

function showTab(name) {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === name));
  if (name === 'company') syncCompanyJobText();
  if (name === 'memory') renderMemories();
  if (name === 'settings') loadSettings();
}

function activeTabName() {
  return document.querySelector('.tabs button.active')?.dataset.tab || 'chat';
}

function setStatus(msg, isErr = false) {
  const el = $('#status');
  el.textContent = msg;
  el.className = isErr ? 'err' : 'ok';
}

function setMemStatus(msg, isErr = false) {
  const el = $('#memStatus');
  el.textContent = msg;
  el.className = isErr ? 'err' : 'ok';
}

async function getSessionId() {
  if (state.sessionId) return state.sessionId;
  try {
    const { opencodeSessionId } = await chrome.storage.session.get('opencodeSessionId');
    state.sessionId = opencodeSessionId || crypto.randomUUID();
    if (!opencodeSessionId) await chrome.storage.session.set({ opencodeSessionId: state.sessionId });
  } catch {
    state.sessionId = crypto.randomUUID();
  }
  return state.sessionId;
}

async function ensureHostPermission(rawBaseUrl) {
  const checked = validateBaseUrl(rawBaseUrl);
  if (!checked.ok) throw new Error(checked.error);
  const url = new URL(checked.url);
  // Chrome 权限匹配模式不带端口，用协议 + 主机名拼 origin 模式（如 http://localhost/*）
  const origin = `${url.protocol}//${url.hostname}/*`;
  let has = false;
  try {
    has = await chrome.permissions.contains({ origins: [origin] });
  } catch {
    has = false;
  }
  if (has) return;
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: [origin] });
  } catch {
    throw new Error(`无法申请访问 ${url.host} 的权限：该域名未在 manifest.json 的 optional_host_permissions 中声明`);
  }
  if (!granted) throw new Error(`未授予访问 ${url.host} 的权限，无法调用该接口`);
}

function button(label, onClick, cls = '') {
  const b = document.createElement('button');
  b.textContent = label;
  if (cls) b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function parseManual(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(我|对方)[:：]\s*(.*)$/);
      return m && m[2] ? { role: m[1] === '我' ? 'me' : 'them', text: m[2] } : null;
    })
    .filter(Boolean);
}

function currentConversation() {
  const manual = $('#manualConv').value;
  return manual.trim() ? parseManual(manual) : state.conversation;
}

async function readConversation() {
  setStatus('读取中…');
  try {
    const tab = await activeTab();
    if (!tab?.url?.startsWith('https://www.zhipin.com/')) {
      setStatus('请先打开 BOSS 直聘聊天页', true);
      return;
    }
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'readConversation' });
    state.conversation = res?.messages || [];
    if (res?.jobText && !$('#jobText').value) $('#jobText').value = res.jobText;
    setStatus(state.conversation.length ? `已读取 ${state.conversation.length} 条消息` : '未识别到对话，请用下方手动粘贴', !state.conversation.length);
    renderConv();
  } catch (e) {
    setStatus('读取失败：请刷新 BOSS 聊天页后重试', true);
  }
}

function renderConv() {
  const box = $('#convView');
  box.innerHTML = '';
  currentConversation()
    .slice(-12)
    .forEach((m) => {
      const row = document.createElement('div');
      row.className = `msg ${m.role}`;
      const text = document.createElement('span');
      text.textContent = `${m.role === 'me' ? '我' : '对方'}：${m.text}`;
      row.append(text, button('记住', () => {
        $('#memContent').value = m.text;
        showTab('memory');
      }, 'mini'));
      box.append(row);
    });
}

async function generate() {
  const conversation = currentConversation();
  if (!conversation.length) {
    setStatus('没有可用的对话内容', true);
    return;
  }
  const btn = $('#btnGenerate');
  btn.disabled = true;
  setStatus('生成中…');
  try {
    const settings = await getSettings();
    if (!settings.apiKey) throw new Error('请先在“设置”中填写 API Key');
    await ensureHostPermission(settings.baseUrl);
    const res = await chrome.runtime.sendMessage({
      type: 'generate',
      conversation,
      jobText: $('#jobText').value,
      sessionId: await getSessionId(),
    });
    if (!res?.ok) throw new Error(res?.error || '生成失败');
    state.candidates = res.candidates;
    state.suggestions = res.memorySuggestions;
    renderCandidates();
    renderSuggestions();
    renderUsed(res.usedMemories);
    setStatus(state.candidates.length ? '已生成，请选择或修改' : '模型没有返回候选，请重试', !state.candidates.length);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

function renderUsed(list) {
  $('#used').textContent = list.length ? `本次带入的记忆：${list.map((m) => m.content).join('；')}` : '';
}

function renderCandidateList(box, candidates, say) {
  box.innerHTML = '';
  candidates.forEach((c) => {
    const card = document.createElement('div');
    card.className = 'card';
    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = `${c.label || '候选'}${c.note ? ' · ' + c.note : ''}`;
    const ta = document.createElement('textarea');
    ta.rows = 3;
    ta.value = c.text || '';
    const bar = document.createElement('div');
    bar.className = 'row';
    bar.append(
      button('复制', async () => {
        try {
          await navigator.clipboard.writeText(ta.value);
          say('已复制');
        } catch {
          say('复制失败，请手动选择复制', true);
        }
      }),
      button('填入输入框', () => insertIntoPage(ta.value, say), 'primary')
    );
    card.append(title, ta, bar);
    box.append(card);
  });
}

function renderCandidates() {
  renderCandidateList($('#candidates'), state.candidates, setStatus);
}

async function insertIntoPage(text, say = setStatus) {
  try {
    const tab = await activeTab();
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'insertReply', text });
    if (res?.ok) say('已填入输入框，请检查后自行发送');
    else say(res?.error || '填入失败', true);
  } catch (e) {
    say('填入失败：请确认已打开聊天页并刷新', true);
  }
}

function setGreetStatus(msg, isErr = false) {
  const el = $('#greetStatus');
  el.textContent = msg;
  el.className = isErr ? 'err' : 'ok';
}

function initGreetTemplates() {
  const sel = $('#greetTemplate');
  GREET_TEMPLATES.forEach((t) => {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.name;
    sel.append(opt);
  });
  sel.value = DEFAULT_GREET_TEMPLATE_ID;
  sel.addEventListener('change', renderGreetTemplate);
  renderGreetTemplate();
}

function templateBlock(box, label, text) {
  const wrap = document.createElement('div');
  wrap.className = 'tpl-block';
  const title = document.createElement('b');
  title.textContent = label;
  const body = document.createElement('div');
  body.textContent = text;
  wrap.append(title, body);
  box.append(wrap);
}

function renderGreetTemplate() {
  const t = getGreetTemplate($('#greetTemplate').value);
  const info = $('#greetTemplateInfo');
  const box = $('#greetTemplateDetail');
  const concrete = !!(t && t.id !== 'auto' && t.skeleton);
  $('#btnApplyTemplate').disabled = !concrete;
  $('#btnCopyTemplateExample').disabled = !concrete;
  box.innerHTML = '';
  if (!concrete) {
    info.textContent = t?.scene || '不指定模板：AI 会根据岗位和你的资料自由发挥，三条候选风格不同。';
    templateBlock(box, '使用提示', '选一个具体模板后，AI 会按该模板的结构组织 3 条候选；也可以点“套用骨架到草稿”自己改。');
    return;
  }
  info.textContent = `适用场景：${t.scene}`;
  templateBlock(box, '结构', t.structure);
  templateBlock(box, '话术骨架（把【】替换成你的真实信息）', t.skeleton);
  templateBlock(box, '示例（经历与数据为虚构，仅参考语气）', t.example);
  if (t.guide) templateBlock(box, '写法', t.guide);
  if (t.tip) templateBlock(box, '小提示', t.tip);
}

async function readJob() {
  const btn = $('#btnReadJob');
  btn.disabled = true;
  setGreetStatus('读取中…');
  try {
    const tab = await activeTab();
    if (!tab?.url?.startsWith('https://www.zhipin.com/')) {
      setGreetStatus('请先打开 BOSS 直聘职位详情页或聊天页', true);
      return;
    }
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'readJob' });
    const parts = [
      [res?.title, res?.company, res?.salary].filter(Boolean).join(' ｜ '),
      res?.description,
    ].filter(Boolean);
    if (!res?.description) {
      setGreetStatus('未识别到职位描述，请手动粘贴 JD', true);
      return;
    }
    state.jobMeta = { title: res.title || '', company: res.company || '', salary: res.salary || '' };
    $('#jobDesc').value = parts.join('\n');
    setGreetStatus('已读取职位描述，可修改后点“生成打招呼语”');
  } catch (e) {
    setGreetStatus('读取失败：请刷新当前 BOSS 页面后重试', true);
  } finally {
    btn.disabled = false;
  }
}

function jobLabel(job) {
  if (!job) return '';
  return job.title || job.text.split('\n')[0].slice(0, 30);
}

function renderSavedJob() {
  const job = state.savedJob;
  $('#btnClearJob').hidden = !job;
  $('#savedJobInfo').textContent = job
    ? `当前岗位：${jobLabel(job)}（已保存，生成打招呼语和对话回复时都会带入）`
    : '尚未保存当前岗位';
  const chatJob = $('#jobText').value.trim();
  const fromSaved = job && chatJob === job.text;
  $('#savedJobMeta').textContent = job && fromSaved
    ? `已带入当前岗位：${jobLabel(job)}（可在“打招呼”页修改或清除）`
    : '';
}

async function loadSavedJob() {
  state.savedJob = await getSavedJob();
  if (state.savedJob && !$('#jobText').value.trim()) {
    $('#jobText').value = state.savedJob.text;
  }
  renderSavedJob();
}

async function saveCurrentJob() {
  const text = $('#jobDesc').value.trim();
  if (!text) {
    setGreetStatus('请先读取或粘贴职位描述', true);
    return null;
  }
  const firstLine = text.split('\n')[0];
  const meta = state.jobMeta && firstLine.includes(state.jobMeta.title || '\u0000') ? state.jobMeta : {};
  state.savedJob = await saveJob({
    title: meta.title || firstLine.slice(0, 30),
    company: meta.company || '',
    salary: meta.salary || '',
    text,
  });
  $('#jobText').value = state.savedJob.text;
  renderSavedJob();
  return state.savedJob;
}

async function generateGreeting() {
  const jobText = $('#jobDesc').value.trim();
  if (!jobText) {
    setGreetStatus('请先读取或粘贴职位描述', true);
    return;
  }
  const btn = $('#btnGreet');
  btn.disabled = true;
  setGreetStatus('生成中…');
  try {
    if (jobText !== state.savedJob?.text) await saveCurrentJob();
    const settings = await getSettings();
    if (!settings.apiKey) throw new Error('请先在“设置”中填写 API Key');
    await ensureHostPermission(settings.baseUrl);
    const res = await chrome.runtime.sendMessage({
      type: 'greet',
      jobText,
      highlight: $('#greetHighlight').value,
      templateId: $('#greetTemplate').value,
      sessionId: await getSessionId(),
    });
    if (!res?.ok) throw new Error(res?.error || '生成失败');
    state.greetCandidates = res.candidates;
    renderCandidateList($('#greetCandidates'), state.greetCandidates, setGreetStatus);
    $('#greetUsed').textContent = res.usedMemories?.length
      ? `本次带入的记忆：${res.usedMemories.map((m) => m.content).join('；')}`
      : '';
    const tplLabel = res.templateName ? `已按「${res.templateName}」生成，请选择或修改` : '已生成，请选择或修改';
    setGreetStatus(state.greetCandidates.length ? tplLabel : '模型没有返回候选，请重试', !state.greetCandidates.length);
  } catch (e) {
    setGreetStatus(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

function setCompanyStatus(msg, isErr = false) {
  const el = $('#companyStatus');
  el.textContent = msg;
  el.className = isErr ? 'err' : 'ok';
}

function suggestedJobText() {
  return (state.savedJob?.text || $('#jobDesc').value || '').trim();
}

// 用户没手动改过“参考岗位描述”时，自动跟随当前岗位 / 打招呼页的 JD
function syncCompanyJobText() {
  if (!state.companyJobAuto) return;
  $('#companyJobText').value = suggestedJobText();
}

async function readCompany() {
  const btn = $('#btnReadCompany');
  btn.disabled = true;
  setCompanyStatus('读取中…');
  try {
    const tab = await activeTab();
    if (!tab?.url?.startsWith('https://www.zhipin.com/')) {
      setCompanyStatus('请先打开 BOSS 直聘职位详情页、聊天页或公司主页', true);
      return;
    }
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'readCompany' });
    const raw = String(res?.raw || '').trim();
    if (!res?.ok || !raw) {
      setCompanyStatus('未识别到公司信息，请手动粘贴公司介绍', true);
      return;
    }
    state.company = { name: res.name || '', url: res.url || '' };
    $('#companyInfo').value = raw;
    const meta = [];
    if (res.name) meta.push(`公司：${res.name}`);
    if (res.url) meta.push(`来源：${res.url}`);
    $('#companyMeta').textContent = meta.join(' ｜ ');
    syncCompanyJobText();
    setCompanyStatus(`已读取公司信息${res.name ? '：' + res.name : ''}，可修改后点“分析这家公司”`);
  } catch (e) {
    setCompanyStatus('读取失败：请刷新 BOSS 页面后重试', true);
  } finally {
    btn.disabled = false;
  }
}

function riskMeta(level) {
  if (level === 'low') return { label: '风险较低', cls: 'risk-low' };
  if (level === 'medium') return { label: '需留意风险', cls: 'risk-medium' };
  if (level === 'high') return { label: '风险较高', cls: 'risk-high' };
  return null;
}

function analysisRow(label, value) {
  if (!value) return null;
  const wrap = document.createElement('div');
  wrap.className = 'tpl-block';
  const title = document.createElement('b');
  title.textContent = label;
  const body = document.createElement('div');
  body.textContent = value;
  wrap.append(title, body);
  return wrap;
}

function analysisListCard(title, items) {
  if (!Array.isArray(items) || !items.length) return null;
  const card = document.createElement('div');
  card.className = 'card';
  const head = document.createElement('div');
  head.className = 'card-title';
  head.textContent = title;
  const ul = document.createElement('ul');
  ul.className = 'analysis-list';
  items.forEach((t) => {
    const li = document.createElement('li');
    li.textContent = t;
    ul.append(li);
  });
  card.append(head, ul);
  return card;
}

function companyAnalysisToText(a) {
  const lines = [];
  const risk = riskMeta(a.riskLevel);
  if (risk) lines.push(`风险等级：${risk.label}${a.riskNote ? '（' + a.riskNote + '）' : ''}`);
  else if (a.riskNote) lines.push(`风险提示：${a.riskNote}`);
  if (a.summary) lines.push(`公司概况：${a.summary}`);
  if (a.business) lines.push(`主营业务：${a.business}`);
  if (a.match) lines.push(`与我的匹配点：${a.match}`);
  if (a.pros?.length) lines.push(`优势：\n${a.pros.map((x) => `- ${x}`).join('\n')}`);
  if (a.risks?.length) lines.push(`风险 / 疑点：\n${a.risks.map((x) => `- ${x}`).join('\n')}`);
  if (a.verify?.length) lines.push(`建议核实：\n${a.verify.map((x) => `- ${x}`).join('\n')}`);
  if (a.questions?.length) lines.push(`可以问的问题：\n${a.questions.map((x) => `- ${x}`).join('\n')}`);
  if (a.advice) lines.push(`建议：${a.advice}`);
  return lines.join('\n');
}

function renderCompanyAnalysis(a, usedMemories = []) {
  const box = $('#companyResult');
  box.innerHTML = '';
  if (!a) return;

  const overview = document.createElement('div');
  overview.className = 'card';
  const head = document.createElement('div');
  head.className = 'result-head';
  const title = document.createElement('span');
  title.className = 'card-title';
  title.textContent = '公司分析结果';
  head.append(title);
  const risk = riskMeta(a.riskLevel);
  if (risk) {
    const badge = document.createElement('span');
    badge.className = `risk-badge ${risk.cls}`;
    badge.textContent = risk.label;
    head.append(badge);
  }
  overview.append(head);
  [
    analysisRow('风险判断', a.riskNote),
    analysisRow('公司概况', a.summary),
    analysisRow('主营业务', a.business),
    analysisRow('与你的匹配点', a.match),
    analysisRow('建议', a.advice),
  ]
    .filter(Boolean)
    .forEach((n) => overview.append(n));
  box.append(overview);

  [
    analysisListCard('优势', a.pros),
    analysisListCard('风险 / 疑点', a.risks),
    analysisListCard('建议核实（官方渠道）', a.verify),
    analysisListCard('面试 / 沟通时可以问', a.questions),
  ]
    .filter(Boolean)
    .forEach((n) => box.append(n));

  if (usedMemories?.length) {
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `本次带入的记忆：${usedMemories.map((m) => m.content).join('；')}`;
    box.append(meta);
  }

  const bar = document.createElement('div');
  bar.className = 'row';
  bar.append(
    button('复制分析结果', async () => {
      try {
        await navigator.clipboard.writeText(companyAnalysisToText(a));
        setCompanyStatus('已复制分析结果');
      } catch {
        setCompanyStatus('复制失败，请手动选择复制', true);
      }
    })
  );
  box.append(bar);
}

async function analyzeCompany() {
  const raw = $('#companyInfo').value.trim();
  if (!raw) {
    setCompanyStatus('请先读取或粘贴公司资料', true);
    return;
  }
  const btn = $('#btnAnalyzeCompany');
  btn.disabled = true;
  setCompanyStatus('分析中…（约需 10~30 秒）');
  try {
    const settings = await getSettings();
    if (!settings.apiKey) throw new Error('请先在“设置”中填写 API Key');
    await ensureHostPermission(settings.baseUrl);
    const res = await chrome.runtime.sendMessage({
      type: 'analyzeCompany',
      company: { name: state.company?.name || '', raw, url: state.company?.url || '' },
      jobText: $('#companyJobText').value.trim(),
      sessionId: await getSessionId(),
    });
    if (!res?.ok) throw new Error(res?.error || '分析失败');
    state.companyAnalysis = res.analysis;
    renderCompanyAnalysis(res.analysis, res.usedMemories);
    setCompanyStatus('分析完成，仅供参考；关键信息请到官方渠道核实');
  } catch (e) {
    setCompanyStatus(e?.message || String(e), true);
  } finally {
    btn.disabled = false;
  }
}

function renderSuggestions() {
  const box = $('#memorySuggest');
  box.innerHTML = '';
  if (!state.suggestions.length) return;
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = '值得记住的信息（确认后才保存）';
  box.append(title);
  state.suggestions.forEach((s) => {
    const card = document.createElement('div');
    card.className = 'card';
    const text = document.createElement('div');
    text.textContent = `[${CATEGORY_LABELS[s.category] || '其他'}] ${s.content}`;
    const bar = document.createElement('div');
    bar.className = 'row';
    bar.append(
      button('确认保存', () => confirmSuggestion(s, card), 'primary'),
      button('忽略', () => card.remove())
    );
    card.append(text, bar);
    box.append(card);
  });
}

async function confirmSuggestion(s, card) {
  const list = await getMemories();
  if (findSimilar(list, s.content)) {
    setStatus('已有相似记忆，未重复保存');
    card.remove();
    return;
  }
  list.push(newMemory({ category: s.category, content: s.content, tags: s.tags, source: 'suggested-confirmed' }));
  await saveMemories(list);
  card.remove();
  setStatus('已记住');
}

async function renderMemories() {
  const all = await getMemories();
  const q = $('#memSearch').value.trim().toLowerCase();
  const cat = $('#memFilter').value;
  const list = all
    .filter((m) => !cat || m.category === cat)
    .filter((m) => {
      const tags = Array.isArray(m.tags) ? m.tags : [];
      return !q || String(m.content || '').toLowerCase().includes(q) || tags.some((t) => String(t).toLowerCase().includes(q));
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  $('#memCount').textContent = `共 ${all.length} 条，核心 ${all.filter((m) => m.priority === 'core').length} 条`;
  const box = $('#memList');
  box.innerHTML = '';
  list.forEach((m) => {
    const tags = Array.isArray(m.tags) ? m.tags : [];
    const enabled = m.enabled !== false;
    const card = document.createElement('div');
    card.className = 'card' + (enabled ? '' : ' disabled');
    const title = document.createElement('div');
    title.textContent = `[${CATEGORY_LABELS[m.category] || '其他'}][${PRIORITY_LABELS[m.priority] || '普通'}] ${m.content}`;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `标签：${tags.join('、') || '无'} ｜ 来源：${m.source}`;
    const bar = document.createElement('div');
    bar.className = 'row';
    bar.append(
      button(enabled ? '停用' : '启用', () => updateMemories((l) => l.map((x) => (x.id === m.id ? { ...x, enabled: !enabled, updatedAt: Date.now() } : x)))),
      button('编辑', () => editMemory(m)),
      button('删除', () => {
        if (confirm('确定删除这条记忆？')) updateMemories((l) => l.filter((x) => x.id !== m.id));
      }, 'danger')
    );
    card.append(title, meta, bar);
    box.append(card);
  });
}

async function updateMemories(fn) {
  const list = await getMemories();
  await saveMemories(fn(list));
  renderMemories();
}

function editMemory(m) {
  state.editingId = m.id;
  $('#memCategory').value = m.category;
  $('#memContent').value = m.content;
  $('#memTags').value = m.tags.join('、');
  $('#memPriority').value = m.priority;
  $('#memCancel').hidden = false;
  $('#memSaveBtn').textContent = '保存修改';
}

function resetMemForm() {
  state.editingId = null;
  $('#memForm').reset();
  $('#memCancel').hidden = true;
  $('#memSaveBtn').textContent = '保存';
}

function saveMemoryFromForm() {
  const content = $('#memContent').value.trim();
  if (!content) {
    setMemStatus('请先填写记忆内容', true);
    $('#memContent').focus();
    return;
  }
  $('#memForm').requestSubmit();
}

$('#memCancel').addEventListener('click', resetMemForm);

$('#memForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const content = $('#memContent').value.trim();
  if (!content) return;
  if (hasSensitive(content) && !confirm('内容疑似包含手机号、身份证号或邮箱，仍要保存吗？')) return;

  const data = {
    category: $('#memCategory').value,
    content,
    tags: normTags($('#memTags').value),
    priority: $('#memPriority').value,
  };
  const list = await getMemories();
  if (state.editingId) {
    const next = list.map((m) => (m.id === state.editingId ? { ...m, ...data, content: content.slice(0, 80), updatedAt: Date.now() } : m));
    await saveMemories(next);
  } else {
    if (findSimilar(list, content) && !confirm('已有相似记忆，仍然保存？')) return;
    list.push(newMemory({ ...data, source: 'manual' }));
    await saveMemories(list);
  }
  resetMemForm();
  renderMemories();
  setMemStatus('记忆已保存');
});

$('#btnExport').addEventListener('click', async () => {
  const blob = new Blob([JSON.stringify(await getMemories(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `boss-memories-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$('#importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const incoming = JSON.parse(await file.text());
    if (!Array.isArray(incoming)) throw new Error('文件格式不正确');
    const list = await getMemories();
    let count = 0;
    for (const m of incoming) {
      if (!m?.content || findSimilar(list, m.content)) continue;
      list.push(newMemory(m));
      count++;
    }
    await saveMemories(list);
    renderMemories();
    setMemStatus(`已导入 ${count} 条记忆`);
  } catch (err) {
    setMemStatus('导入失败：' + (err?.message || String(err)), true);
  }
  e.target.value = '';
});

$('#memSearch').addEventListener('input', renderMemories);
$('#memFilter').addEventListener('change', renderMemories);

$('#btnClearMem').addEventListener('click', async () => {
  if (!confirm('确定清空全部记忆？此操作不可恢复。')) return;
  await saveMemories([]);
  renderMemories();
  setMemStatus('记忆已清空');
  setSettingsStatus('记忆已清空');
});

async function loadSettings() {
  const s = await getSettings();
  SETTING_FIELDS.forEach((k) => ($('#s_' + k).value = s[k] ?? ''));
  $('#s_redact').checked = !!s.redact;
}

function setSettingsStatus(msg, isErr = false) {
  const el = $('#settingsStatus');
  el.textContent = msg;
  el.className = isErr ? 'err' : 'ok';
}

let settingsSaving = false;

async function saveSettingsFromForm() {
  if (settingsSaving) return;
  settingsSaving = true;
  try {
    const checked = validateBaseUrl($('#s_baseUrl').value);
    if (!checked.ok) throw new Error(checked.error);
    await ensureHostPermission(checked.url);
    const s = await getSettings();
    SETTING_FIELDS.forEach((k) => (s[k] = $('#s_' + k).value));
    s.baseUrl = checked.url;
    s.temperature = clampNumber(s.temperature, TEMPERATURE_RANGE.min, TEMPERATURE_RANGE.max, 0.8);
    s.maxChars = Math.round(clampNumber(s.maxChars, MAX_CHARS_RANGE.min, MAX_CHARS_RANGE.max, 80));
    s.redact = $('#s_redact').checked;
    await saveSettings(s);
    const saved = sanitizeSettings(s);
    $('#s_baseUrl').value = saved.baseUrl;
    $('#s_temperature').value = saved.temperature;
    $('#s_maxChars').value = saved.maxChars;
    setSettingsStatus('设置已保存');
  } catch (e) {
    setSettingsStatus(e?.message || String(e), true);
  } finally {
    settingsSaving = false;
  }
}

$('#btnSaveSettings').addEventListener('click', saveSettingsFromForm);

$('#btnTestConnection').addEventListener('click', async () => {
  const btn = $('#btnTestConnection');
  const checked = validateBaseUrl($('#s_baseUrl').value);
  if (!checked.ok) {
    setSettingsStatus(checked.error, true);
    return;
  }
  btn.disabled = true;
  setSettingsStatus('正在测试连接…');
  try {
    await ensureHostPermission(checked.url);
    const current = await getSettings();
    const draft = sanitizeSettings({
      ...current,
      apiKey: $('#s_apiKey').value,
      baseUrl: checked.url,
      model: $('#s_model').value,
      temperature: 0,
    });
    if (!draft.apiKey) throw new Error('请先填写 API Key');
    const res = await chrome.runtime.sendMessage({ type: 'test', settings: draft });
    if (!res?.ok) throw new Error(res?.error || '连接失败');
    setSettingsStatus(`连接成功，模型回复：${res.reply || 'OK'}（测试不会自动保存设置）`);
  } catch (e) {
    setSettingsStatus(e?.message || String(e), true);
  } finally {
    btn.disabled = false;
  }
});

$('#btnOpenCodeDefaults').addEventListener('click', () => {
  $('#s_baseUrl').value = OPENCODE_BASE_URL;
  $('#s_model').value = OPENCODE_DEFAULT_MODEL;
  setSettingsStatus('已填入 OpenCode 默认配置，请点击“保存设置”');
});

$('#btnRead').addEventListener('click', readConversation);
$('#btnGenerate').addEventListener('click', generate);
$('#manualConv').addEventListener('input', renderConv);
$('#btnReadJob').addEventListener('click', readJob);
$('#btnGreet').addEventListener('click', generateGreeting);
$('#btnReadCompany').addEventListener('click', readCompany);
$('#btnAnalyzeCompany').addEventListener('click', analyzeCompany);
$('#companyJobText').addEventListener('input', () => {
  state.companyJobAuto = false;
});

$('#btnApplyTemplate').addEventListener('click', () => {
  const t = getGreetTemplate($('#greetTemplate').value);
  if (!t || !t.skeleton) {
    setGreetStatus('请先选择一个具体模板', true);
    return;
  }
  $('#greetDraft').value = t.skeleton;
  $('#greetDraft').focus();
  setGreetStatus('已套用骨架，请把【】替换为你的真实信息');
});

$('#btnCopyTemplateExample').addEventListener('click', async () => {
  const t = getGreetTemplate($('#greetTemplate').value);
  if (!t || !t.example) {
    setGreetStatus('请先选择一个具体模板', true);
    return;
  }
  try {
    await navigator.clipboard.writeText(t.example);
    setGreetStatus('已复制示例（经历与数据为虚构，请替换成你的真实信息）');
  } catch {
    setGreetStatus('复制失败，请手动选择复制', true);
  }
});

$('#btnCopyDraft').addEventListener('click', async () => {
  const text = $('#greetDraft').value.trim();
  if (!text) {
    setGreetStatus('草稿为空，先选择模板或手动填写', true);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    setGreetStatus('已复制草稿');
  } catch {
    setGreetStatus('复制失败，请手动选择复制', true);
  }
});

$('#btnInsertDraft').addEventListener('click', () => {
  const text = $('#greetDraft').value.trim();
  if (!text) {
    setGreetStatus('草稿为空，先选择模板或手动填写', true);
    return;
  }
  insertIntoPage(text, setGreetStatus);
});

$('#btnSaveJob').addEventListener('click', async () => {
  const job = await saveCurrentJob();
  if (job) {
    setGreetStatus('已保存为当前岗位，对话页生成回复时会自动带入');
    setStatus('已带入当前岗位：' + jobLabel(job));
  }
});

$('#btnClearJob').addEventListener('click', async () => {
  if (!confirm('确定清除当前岗位？清除后对话回复不再带入该岗位描述。')) return;
  const old = state.savedJob;
  await clearJob();
  state.savedJob = null;
  state.jobMeta = null;
  if (old && $('#jobText').value.trim() === old.text) $('#jobText').value = '';
  renderSavedJob();
  setGreetStatus('已清除当前岗位');
});

$('#jobDesc').addEventListener('input', () => {
  state.jobMeta = null;
});

$('#jobText').addEventListener('input', renderSavedJob);

function runTabAction(tab, isRead) {
  if (tab === 'chat') {
    if (isRead) readConversation();
    else if (!$('#btnGenerate').disabled) generate();
  } else if (tab === 'greet') {
    if (isRead) {
      if (!$('#btnReadJob').disabled) readJob();
    } else if (!$('#btnGreet').disabled) generateGreeting();
  } else if (tab === 'company') {
    if (isRead) {
      if (!$('#btnReadCompany').disabled) readCompany();
    } else if (!$('#btnAnalyzeCompany').disabled) analyzeCompany();
  } else if (!isRead) {
    if (tab === 'memory') saveMemoryFromForm();
    else if (tab === 'settings') saveSettingsFromForm();
  }
}

function dispatchCommand(action) {
  if (action !== 'primary' && action !== 'read') return;
  if (!appReady) {
    commandQueue.push(action);
    return;
  }
  runTabAction(activeTabName(), action === 'read');
}

async function consumePendingSidepanelCommand() {
  try {
    const { pendingSidepanelCommand: pending } = await chrome.storage.session.get('pendingSidepanelCommand');
    if (!pending) return;
    await chrome.storage.session.remove('pendingSidepanelCommand');
    const action = typeof pending === 'string' ? pending : pending.action;
    const at = typeof pending === 'object' ? Number(pending.at) || 0 : Date.now();
    if (Date.now() - at > 15000) return;
    dispatchCommand(action);
  } catch {}
}

// 侧边栏聚焦时的快捷键
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  const mod = e.ctrlKey || e.metaKey;
  const tab = activeTabName();

  const digit = /^Digit([1-5])$/.exec(e.code || '');
  if (digit && e.altKey && !mod && !e.shiftKey) {
    e.preventDefault();
    showTab(TAB_ORDER[Number(digit[1]) - 1]);
    return;
  }

  if (mod && !e.altKey && e.key === 'Enter') {
    if (e.repeat) {
      e.preventDefault();
      return;
    }
    const editingResult =
      e.target instanceof Element &&
      e.target.closest('#candidates, #greetCandidates, #greetDraft, #companyResult, #memorySuggest');
    if (editingResult) return;
    e.preventDefault();
    runTabAction(tab, e.shiftKey);
    return;
  }

  if (mod && !e.altKey && !e.shiftKey && !e.repeat && (e.code === 'KeyS' || String(e.key).toLowerCase() === 's')) {
    e.preventDefault();
    if (tab === 'settings') saveSettingsFromForm();
    else if (tab === 'memory') saveMemoryFromForm();
  }
});

// 后台 commands.onCommand 转发来的命令（侧边栏未聚焦时也可执行）
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'sidepanel-command') dispatchCommand(msg.action);
});

(async () => {
  initGreetTemplates();
  await loadSettings();
  await loadSavedJob();
  await readConversation();
  appReady = true;
  await consumePendingSidepanelCommand();
  while (commandQueue.length) dispatchCommand(commandQueue.shift());
})();
