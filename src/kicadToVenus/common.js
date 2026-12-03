export function fail(node, message, code = 'UNSUPPORTED_FEATURE') {
  const error = new Error(message);
  error.code = code;
  if (node) {
    error.line = node.line;
    error.column = node.column;
  }
  throw error;
}

export const child = (node, key) => node?.children.find(item => item.key === key);
export const children = (node, key) => node?.children.filter(item => item.key === key) ?? [];
export const value = (node, index = 0, fallback = '') => node?.values[index] ?? fallback;

export function number(node, index = 0, fallback) {
  const raw = node?.values[index];
  if (raw === undefined && fallback !== undefined) return fallback;
  if (typeof raw !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw) || !Number.isFinite(Number(raw))) {
    fail(node, 'Expected a finite decimal number' + (node ? ' in ' + node.key : ''), 'INVALID_INPUT');
  }
  return Number(raw);
}

export const point = node => [number(node, 0), -number(node, 1)];

const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;', '\n': '&#10;', '\t': '&#9;' };

function attribute(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(null, 'Non-finite XML coordinate', 'INVALID_INPUT');
    return String(Number(value.toFixed(9)));
  }
  const text = String(value);
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text)) {
    fail(null, 'Character cannot be represented in XML 1.0', 'INVALID_INPUT');
  }
  return text.replace(/[&<>"\r\n\t]/g, char => escapes[char]);
}

// Child elements are serialized by tag(); all user-supplied text goes through attributes.
export function tag(name, attrs = {}, contents = []) {
  const pairs = Object.entries(attrs).filter(([, v]) => v !== undefined && v !== null);
  const opening = '<' + name + pairs.map(([k, v]) => ' ' + k + '="' + attribute(v) + '"').join('');
  const body = Array.isArray(contents) ? contents.join('') : contents;
  return body ? opening + '>' + body + '</' + name + '>' : opening + '/>';
}
