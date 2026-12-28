// 从模型回复中提取 JSON 值。模型偶尔会输出说明文字、代码围栏、字符串内裸换行、
// 未转义的英文双引号或尾随逗号，严格 JSON.parse 会失败；这里先按结构提取，再做保守修复。

function nextNonWs(s, from) {
  let i = from;
  while (i < s.length && /\s/.test(s[i])) i++;
  return s[i] || '';
}

// 字符串里的 `"` 后面如果不是结构字符，就按内容里的英文引号处理，而不是字符串结束
function isClosingQuote(s, i) {
  const next = nextNonWs(s, i + 1);
  return next === '' || next === ',' || next === '}' || next === ']' || next === ':';
}

function scanBalanced(s, start) {
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"' && isClosingQuote(s, i)) inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] !== ch) return '';
      stack.pop();
      if (!stack.length) return s.slice(start, i + 1);
    }
  }
  return '';
}

// 转义字符串内部的裸控制字符和未转义英文双引号，并去掉对象/数组末尾的多余逗号
export function repairJsonLike(text) {
  const s = String(text || '');
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
        continue;
      }
      if (ch === '\\') {
        const next = s[i + 1];
        const validSimple = next !== undefined && '"\\/bfnrt'.includes(next);
        const validUnicode = next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6));
        if (validSimple || validUnicode) {
          out += ch;
          esc = true;
        } else {
          // 非法转义（如 Windows 路径 C:\Users）按字面反斜杠处理
          out += '\\\\';
        }
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === '\r' && s[i + 1] === '\n') {
          i++;
          out += '\\n';
        } else if (ch === '\n' || ch === '\r') {
          out += '\\n';
        } else if (ch === '\t') {
          out += '\\t';
        } else {
          out += '\\u' + code.toString(16).padStart(4, '0');
        }
        continue;
      }
      if (ch === '"') {
        if (isClosingQuote(s, i)) {
          out += '"';
          inStr = false;
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      const next = nextNonWs(s, i + 1);
      if (next === '}' || next === ']') continue;
    }
    out += ch;
  }
  return out;
}

export function extractJsonValues(text) {
  let raw = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\u2060]/g, '');
  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, ' ');

  const sources = [raw];
  for (const m of raw.matchAll(/```(?:json|javascript|js)?\s*([\s\S]*?)```/gi)) sources.push(m[1]);

  const values = [];
  const seen = new Set();
  for (const src of sources) {
    for (let start = 0; start < src.length; start++) {
      if (src[start] !== '{' && src[start] !== '[') continue;
      const slice = scanBalanced(src, start);
      if (!slice) continue;
      for (const candidate of [slice, repairJsonLike(slice)]) {
        if (!candidate || seen.has(candidate)) continue;
        seen.add(candidate);
        try {
          const value = JSON.parse(candidate);
          if (value && typeof value === 'object') {
            const sig = JSON.stringify(value);
            if (!values.some((v) => JSON.stringify(v) === sig)) values.push(value);
          }
        } catch {}
      }
    }
  }
  return values;
}
