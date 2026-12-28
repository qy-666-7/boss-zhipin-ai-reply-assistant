export const CATEGORY_LABELS = {
  skill: '技能',
  experience: '经历',
  preference: '偏好',
  style: '风格',
  fact: '琐事',
  other: '其他',
};

export const PRIORITY_LABELS = { core: '核心', normal: '普通', low: '低' };

const PRIORITY_RANK = { core: 0, normal: 1, low: 2 };

export function normTags(tags) {
  const arr = typeof tags === 'string' ? tags.split(/[,，、\s]+/) : tags || [];
  return [...new Set(arr.map((t) => String(t).trim()).filter(Boolean))].slice(0, 10);
}

export function newMemory({ category = 'other', content = '', tags = [], priority = 'normal', source = 'manual', expiresAt } = {}) {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    category: CATEGORY_LABELS[category] ? category : 'other',
    content: String(content).trim().slice(0, 80),
    tags: normTags(tags),
    priority: PRIORITY_RANK[priority] !== undefined ? priority : 'normal',
    enabled: true,
    source,
    createdAt: now,
    updatedAt: now,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function findSimilar(list, content) {
  const norm = (s) => String(s).replace(/\s+/g, '').toLowerCase();
  const target = norm(content);
  if (!target) return null;
  return list.find((m) => {
    const c = norm(m.content);
    return c === target || (target.length >= 6 && c.length >= 6 && (c.includes(target) || target.includes(c)));
  }) || null;
}

export function selectMemories(all, { contextText = '', budget = 600 } = {}) {
  const now = Date.now();
  const list = Array.isArray(all) ? all : [];
  const active = list.filter((m) => m && m.enabled !== false && typeof m.content === 'string' && (!m.expiresAt || m.expiresAt > now));
  const haystack = String(contextText || '').toLowerCase();
  const hits = (m) => (Array.isArray(m.tags) ? m.tags : []).filter((t) => t && haystack.includes(String(t).toLowerCase())).length;

  const core = active.filter((m) => m.priority === 'core');
  const rest = active
    .filter((m) => m.priority !== 'core')
    .map((m) => ({ m, score: hits(m) }))
    .filter((x) => x.m.priority === 'normal' || x.score > 0)
    .sort((a, b) => (PRIORITY_RANK[a.m.priority] ?? 1) - (PRIORITY_RANK[b.m.priority] ?? 1) || b.score - a.score)
    .map((x) => x.m);

  const picked = [];
  let used = 0;
  // 核心记忆也受总预算约束，避免条目过多时把 prompt 无限撑大
  for (const m of core) {
    if (used + m.content.length > budget) continue;
    picked.push(m);
    used += m.content.length;
  }
  for (const m of rest) {
    if (used + m.content.length > budget) continue;
    picked.push(m);
    used += m.content.length;
  }
  return { picked };
}
