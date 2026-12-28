// 页面选择器集中在这里。BOSS 直聘改版后优先更新这一段。
// 结构参考（2026-12）：
//   职位详情页 /job_detail/xxx.html ：标题 .job-banner .name h1；薪资 .job-banner .salary；JD .job-sec-text；公司侧栏 .sider-company
//   搜索页右侧详情面板：.job-detail-box 内的 .job-name / .desc / .job-sec-text / .salary
//   聊天页：消息 .chat-conversation .message-item（我方 .item-myself / 对方 .item-friend）；输入框 #chat-input
const SEL = {
  // 聊天
  messageItems: '.chat-conversation .message-item, .message-item',
  // 优先取具体的消息文本节点，避免先命中“已读/时间”等 class 里带 text 的短节点
  messageText: [
    '.message-text',
    '.text',
    '.message-content',
    '[class*="message-text"]',
    '[class*="text-content"]',
  ],
  chatInput: '#chat-input',

  // 职位标题（按优先级）
  jobTitle: [
    '.job-banner .name h1',
    '.job-banner .job-name',
    '.job-banner h1',
    '.job-detail-box .job-name',
    '.job-detail-header .job-name',
    '.job-detail-container .job-name',
  ],
  // 薪资（按优先级）
  jobSalary: [
    '.job-banner .salary',
    '.job-banner .job-salary',
    '.job-detail-box .salary',
    '.job-detail-box .job-salary',
    '.info-primary .salary',
    '.salary',
    '.job-salary',
  ],
  // 职位描述（按优先级，只在这些精确选择器里找）
  jobDesc: [
    '.job-detail-section .job-sec-text',
    '.job-sec-text',
    '.job-detail-body .job-sec-text',
    '.job-detail-body .desc',
    '.job-detail-box .desc',
    '.job-detail-box .job-sec-text',
    '.job-detail .job-sec-text',
    '.job-detail-section .text',
    '.job-detail .text',
  ],
  // 公司名（按优先级）
  jobCompany: [
    '.sider-company .company-info a[ka="job-detail-company_custompage"]',
    '.sider-company .company-name',
    '.sider-company .company-info a',
    '.sider-company .name',
    '.business-info-box .company-name',
    '.job-detail-box .company-name',
    '.job-detail-box .company-info .name',
    '.company-info .name',
    '.company-name',
  ],
  // 这些区域是公司介绍 / HR 信息，绝不当成职位描述
  excludeAncestors: '.sider-company, .sider-company-info, .company-info, .business-info-box, .job-boss-info, [class*="company-desc"], [class*="company-intro"], [class*="company-detail"]',
  jdHeadings: 'h1, h2, h3, h4, h5, div, p, span',
};

// 公司信息（职位详情页侧栏 / 聊天页公司卡片 / 公司主页 /gongsi/...）
// 按优先级尝试，命中第一个有内容的容器就停；公司名和公司介绍都会随页面改版调整，读不到时让用户手动粘贴。
const COMPANY = {
  name: [
    '.sider-company .company-info a[ka="job-detail-company_custompage"]',
    '.sider-company .company-name',
    '.sider-company .company-info a',
    '.sider-company .name',
    '.company-info-box .company-name',
    '.company-info-box .name',
    '.business-info-box .company-name',
    '.business-info-box .name',
    '.company-info .company-name',
    '.company-info .name',
    '.company-name',
    '.job-detail-box .company-name',
  ],
  roots: [
    '.sider-company',
    '.company-info-box',
    '.business-info-box',
    '.company-detail',
    '.company-content',
    '.company-main',
    '.company-intro',
  ],
};

function isVisible(el) {
  if (!el || !el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function cleanInline(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function cleanBlock(text) {
  return String(text || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractMessageText(el) {
  for (const sel of SEL.messageText) {
    let node;
    try {
      node = el.querySelector(sel);
    } catch {
      continue;
    }
    const text = cleanBlock(node?.innerText || '');
    if (text) return text;
  }
  return cleanBlock(el.innerText || '');
}

// 从一组候选选择器里按优先级取第一个可见且长度符合要求的文本
function pickText(selectors, { root = document, maxLen = 0, minLen = 1, exclude = true } = {}) {
  for (const sel of selectors) {
    let list;
    try {
      list = Array.from(root.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const el of list) {
      if (!isVisible(el) || (exclude && el.closest(SEL.excludeAncestors))) continue;
      const text = cleanInline(el.innerText);
      if (!text || text.length < minLen) continue;
      if (maxLen && text.length > maxLen) continue;
      return text;
    }
  }
  return '';
}

function extractTitle() {
  let title = pickText(SEL.jobTitle, { maxLen: 60 });
  if (title) return title;

  // 兜底：页面 h1（排除公司信息区）
  const h1 = Array.from(document.querySelectorAll('h1')).find(
    (el) => isVisible(el) && !el.closest(SEL.excludeAncestors) && cleanInline(el.innerText).length <= 60
  );
  if (h1) return cleanInline(h1.innerText);

  // 最后兜底：<title> 一般是「职位名」_城市_薪资-BOSS直聘
  const m = document.title.match(/^[「【]?(.+?)[」】]?[_\-|]/);
  return m ? m[1].trim() : '';
}

function extractSalary() {
  const text = pickText(SEL.jobSalary, { maxLen: 30 });
  if (text && /\d|面议|元|K|薪/.test(text)) return text;
  // 兜底：页面上第一个像薪资的短文本
  const candidates = Array.from(document.querySelectorAll('.job-banner span, .job-detail-box span, .info-primary span'))
    .filter(isVisible)
    .map((el) => cleanInline(el.innerText))
    .filter((t) => t.length <= 20 && /^(\d+([.-]\d+)?\s*[-–—~]\s*\d+([.-]\d+)?\s*[Kk万千]|面议|[Kk]·?\d+薪)/.test(t));
  return candidates[0] || '';
}

function extractCompany() {
  return pickText(SEL.jobCompany, { maxLen: 40, exclude: false });
}

function pickCompanyRoot() {
  for (const sel of COMPANY.roots) {
    let list;
    try {
      list = Array.from(document.querySelectorAll(sel));
    } catch {
      continue;
    }
    let best = null;
    let bestLen = 0;
    for (const el of list) {
      if (!isVisible(el)) continue;
      const len = cleanInline(el.innerText).length;
      if (len >= 20 && len > bestLen) {
        best = el;
        bestLen = len;
      }
    }
    if (best) return best;
  }
  return null;
}

// 兜底：找页面上 class 含 company / brand 的最大可见区块（排除聊天区和 JD 正文）
function fallbackCompanyRoot() {
  const list = Array.from(document.querySelectorAll('[class*="company"], [class*="brand"]'));
  let best = null;
  let bestLen = 0;
  for (const el of list) {
    if (!isVisible(el)) continue;
    if (el.closest('.chat-conversation, .job-sec-text, .job-banner')) continue;
    const len = cleanInline(el.innerText).length;
    if (len >= 40 && len <= 8000 && len > bestLen) {
      best = el;
      bestLen = len;
    }
  }
  if (best) return best;
  return document.querySelector('main, #main, .main') || document.body;
}

// 读取当前页面上的公司信息（职位详情页 / 聊天页公司卡片 / 公司主页）
function readCompany() {
  const name = pickText(COMPANY.name, { maxLen: 60, exclude: false });
  const root = pickCompanyRoot() || fallbackCompanyRoot();
  let raw = root ? cleanBlock(root.innerText) : '';
  raw = raw.slice(0, 6000);
  if (name && !raw.includes(name)) raw = raw ? `${name}\n${raw}` : name;
  const url = location.origin + location.pathname;
  const pageType = location.pathname.startsWith('/gongsi/')
    ? 'company'
    : location.pathname.startsWith('/job_detail/')
      ? 'job'
      : 'other';
  return {
    ok: !!(name || raw.length >= 20),
    name,
    raw,
    url,
    pageType,
  };
}

function extractJD() {
  // 1) 精确选择器
  for (const sel of SEL.jobDesc) {
    let list;
    try {
      list = Array.from(document.querySelectorAll(sel));
    } catch {
      continue;
    }
    for (const el of list) {
      if (!isVisible(el) || el.closest(SEL.excludeAncestors)) continue;
      const text = cleanBlock(el.innerText);
      if (text.length >= 20) return text;
    }
  }

  // 2) 兜底：找到“职位描述 / 岗位描述”标题，取它旁边或所在区块的内容
  const headingSet = new Set();
  const headingNames = new Set(['职位描述', '岗位描述', '职位详情', '职位要求']);
  for (const el of document.querySelectorAll(SEL.jdHeadings)) {
    if (el.children.length > 2) continue;
    // 先做廉价的文本比较，命中后再触发 getComputedStyle，避免全页节点逐个重排
    const t = cleanInline(el.textContent).replace(/[\s:：]/g, '');
    if (!headingNames.has(t)) continue;
    if (!isVisible(el) || el.closest(SEL.excludeAncestors)) continue;
    // 如果命中的是标题内部的 span，则上溯到标题标签本身
    headingSet.add(el.closest('h1, h2, h3, h4, h5') || el);
  }
  for (const h of headingSet) {
    const nodes = [];
    let sib = h.nextElementSibling;
    while (sib && nodes.length < 3) {
      nodes.push(sib);
      sib = sib.nextElementSibling;
    }
    if (h.parentElement) nodes.push(h.parentElement);
    for (const node of nodes) {
      if (node.closest(SEL.excludeAncestors)) continue;
      const raw = cleanBlock(node.innerText).replace(/^(职位描述|岗位描述|职位详情|职位要求)[:：]?\s*/, '');
      if (raw.length >= 20 && raw.length <= 6000) return raw;
    }
  }
  return '';
}

// 读取职位详情页 / 搜索页右侧详情面板 / 聊天页职位卡片上的职位信息
function readJob() {
  const description = extractJD();
  return {
    ok: !!description,
    title: extractTitle(),
    company: extractCompany(),
    salary: extractSalary(),
    description,
  };
}

function readConversation() {
  const scope = document.querySelector('.chat-conversation') || document;
  let items = Array.from(scope.querySelectorAll(SEL.messageItems));
  if (!items.length) {
    items = Array.from(document.querySelectorAll('[class*="message-item"], [class*="item-myself"], [class*="item-friend"]'));
  }
  items = items.filter((el, _, all) => !all.some((other) => other !== el && el.contains(other)));

  const messages = items
    .map((el) => {
      const text = extractMessageText(el);
      if (!text) return null;
      const cls = typeof el.className === 'string' ? el.className : el.getAttribute('class') || '';
      const role = /myself/i.test(cls) || el.classList.contains('item-myself') ? 'me' : 'them';
      return { role, text };
    })
    .filter(Boolean);

  // 聊天页的岗位标题通常在侧边职位卡片里，不在 .chat-conversation 内
  const jobText = pickText(SEL.jobTitle, { maxLen: 60 });
  return { ok: true, messages, jobText };
}

function findInput() {
  const preferred = document.querySelector(SEL.chatInput);
  if (preferred && isVisible(preferred)) return preferred;

  const candidates = Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).filter((el) => {
    // 排除公司信息等区域里可能出现的可编辑元素
    if (!isVisible(el) || el.closest('.sider-company, .job-banner, .job-detail-box')) return false;
    // 兜底只接受聊天区域内，或属性明显像聊天输入框的元素，避免误填搜索框等
    if (el.closest('.chat-conversation, .chat-input, .message-input, .chat-panel, .chat-footer, .input-area')) return true;
    const hint = [
      el.id,
      el.getAttribute('class'),
      el.getAttribute('placeholder'),
      el.getAttribute('aria-label'),
      el.getAttribute('data-placeholder'),
    ].filter(Boolean).join(' ');
    return /chat|message|reply|发送|输入/i.test(hint);
  });
  return candidates[candidates.length - 1] || null;
}

function insertText(text) {
  const el = findInput();
  if (!el) return { ok: false, error: '未找到输入框，请在聊天页内操作' };
  el.focus();

  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    // contenteditable（BOSS 聊天框 #chat-input 是 contenteditable）
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const inserted = document.execCommand('insertText', false, text);
    if (!inserted) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'readConversation') {
    sendResponse(readConversation());
  } else if (msg.type === 'readJob') {
    sendResponse(readJob());
  } else if (msg.type === 'readCompany') {
    sendResponse(readCompany());
  } else if (msg.type === 'insertReply') {
    sendResponse(insertText(msg.text));
  }
  return false;
});
