export function parseSexpr(text) {
  const stack = [];
  let root;
  let pos = 0;
  let line = 1;
  let column = 1;

  function advance(n = 1) {
    for (let i = 0; i < n; i++) {
      if (text[pos] === '\r' && text[pos + 1] === '\n') {
        pos += 2;
        line++;
        column = 1;
        i++;
      } else if (text[pos] === '\n' || text[pos] === '\r') {
        pos++;
        line++;
        column = 1;
      } else {
        pos++;
        column++;
      }
    }
  }

  function error(msg, l, c) {
    const err = new Error(`INVALID_INPUT at ${l}:${c}: ${msg}`);
    err.code = 'INVALID_INPUT';
    err.line = l;
    err.column = c;
    throw err;
  }

  if (text.charCodeAt(0) === 0xfeff) {
    advance(1);
  }

  function accept(type, value, line, column) {
    const parent = stack.at(-1);
    if (type === '(') {
      if (parent && parent.key === null) error('expected a symbol head', line, column);
      if (!parent && root) error('trailing expression', line, column);
      const node = { key: null, values: [], children: [], line, column };
      if (parent) parent.children.push(node);
      else root = node;
      stack.push(node);
    } else if (type === ')') {
      if (!parent || parent.key === null) error('unexpected closing parenthesis', line, column);
      stack.pop();
    } else if (!parent) {
      error('expected a single parenthesized footprint', line, column);
    } else if (parent.key === null) {
      if (type !== 'atom') error('expected a symbol head', line, column);
      parent.key = value;
    } else {
      parent.values.push(value);
    }
  }

  const escMap = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

  while (pos < text.length) {
    const ch = text[pos];
    const sl = line, sc = column;

    if (ch === ';') {
      while (pos < text.length && text[pos] !== '\n' && text[pos] !== '\r') {
        advance(1);
      }
      continue;
    }

    if (ch === '(' || ch === ')') {
      accept(ch, null, sl, sc);
      advance(1);
      continue;
    }

    if (ch === '"') {
      advance(1);
      let value = '';
      let closed = false;
      while (pos < text.length) {
        const c = text[pos];
        if (c === '"') {
          advance(1);
          closed = true;
          break;
        }
        if (c === '\\') {
          if (pos + 1 >= text.length) {
            error('unterminated escape', line, column);
          }
          const next = text[pos + 1];
          if (next in escMap) {
            value += escMap[next];
            advance(2);
          } else {
            value += '\\' + next;
            advance(2);
          }
          continue;
        }
        const start = pos;
        advance(1);
        value += text.slice(start, pos);
      }
      if (!closed) error('unterminated string', sl, sc);
      if (pos < text.length && !/[\s();]/.test(text[pos])) error('adjacent atoms', line, column);
      accept('string', value, sl, sc);
      continue;
    }

    if (/\s/.test(ch)) {
      advance(1);
      continue;
    }

    // bare atom
    let start = pos;
    while (pos < text.length) {
      const c = text[pos];
      if (/\s/.test(c) || c === '(' || c === ')' || c === '"' || c === ';') break;
      advance(1);
    }
    if (pos === start) {
      error(`unexpected character ${JSON.stringify(text[pos])}`, line, column);
    }
    const value = text.slice(start, pos);
    // detect adjacent
    if (pos < text.length) {
      const nc = text[pos];
      if (nc === '"' || (nc !== '(' && nc !== ')' && nc !== ';' && !/\s/.test(nc))) {
        error('adjacent atoms are not allowed', line, column);
      }
    }
    accept('atom', value, sl, sc);
  }

  if (stack.length) error('unclosed parenthesis', stack.at(-1).line, stack.at(-1).column);
  if (root?.key !== 'footprint') error('expected a footprint root', root?.line ?? 1, root?.column ?? 1);
  return root;
}
