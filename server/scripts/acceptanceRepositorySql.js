#!/usr/bin/env node
// 数据层 SQL 可执行性验收（2026-10-30；2026-12-12 Item 13 升级 AST 词法作用域追踪）
//
// 目的：把数据层里的 SQL 逐条拿到隔离库结构上做 `PREPARE`，验证「语法 + 表/列 + 类型」
// 真的能被数据库解析。只分析、不执行、不写任何数据。
//
// Item 13 覆盖口径：
//   - 用 acorn AST 按词法作用域追踪 pool.query / client.query / tx.query 以及受控包装调用
//     （如 const exec = executorOf(tx) / runner = executor.query.bind(executor)），
//     排除同名非 SQL 函数（如 RegExp.exec 或普通局部 exec）；
//   - 按文件、所属函数、位置和语句摘要去重；
//   - 分类输出：static（可静态还原）、finite_enum（有限枚举模板，逐支 PREPARE）、
//     dynamic（运行时动态拼接/插值/变换）、manual_review（待人工确认，不猜测假 SQL）；
//   - 每条可静态还原语句在隔离库上 PREPARE，失败按 PostgreSQL 错误码归类；
//   - 已登记的历史失败放在 governance/repository-sql-known-failures.json。
//
// 用法：
//   node server/scripts/acceptanceRepositorySql.js [--json <输出文件>] [--dirs a,b] [--quiet]
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let acorn = null;
try { acorn = require('acorn'); } catch (_) { acorn = null; }

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_DIRS = ['server/repositories', 'server/db'];
const KNOWN_FAILURES_PATH = path.join(ROOT, 'governance', 'repository-sql-known-failures.json');

// 只认「以语句关键字开头」的字符串，避免把日志文本、WHERE 片段误当成 SQL。
const STATEMENT_START = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(select|insert|update|delete|with|values)\b/i;

function sha8(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 12);
}

// 兼容兜底：如果极少数环境缺少 acorn 或语法解析异常，回退到原始字面量扫描。
const QUERY_LITERAL = /\.query\(\s*(?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*')/g;

function decodeLiteral(raw) {
  const body = raw.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = body[i + 1];
    if (next === undefined) { out += ch; continue; }
    i += 1;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else out += next;
  }
  return out;
}

function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function enclosingNameRegex(source, index) {
  const before = source.slice(0, index).split('\n');
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const match = before[i].match(/^(?:async\s+)?function\s+(\w+)/) || before[i].match(/^const\s+(\w+)\s*=/);
    if (match) return match[1];
  }
  return '(module-scope)';
}

function extractWithRegex(source, file) {
  const out = [];
  QUERY_LITERAL.lastIndex = 0;
  let match;
  while ((match = QUERY_LITERAL.exec(source))) {
    const sql = decodeLiteral(match[1]).trim();
    if (!sql || !STATEMENT_START.test(sql)) continue;
    const afterLiteral = source.slice(match.index + match[0].length).replace(/^\s+/, '');
    const concatenated = afterLiteral.startsWith('+');
    const hasInterpolation = match[1].startsWith('`') && sql.includes('${');
    const dynamic = concatenated || hasInterpolation;
    out.push({
      file,
      line: lineAt(source, match.index),
      fn: enclosingNameRegex(source, match.index),
      classification: dynamic ? 'dynamic' : 'static',
      dynamic,
      reason: hasInterpolation ? 'template' : (concatenated ? 'concatenation' : null),
      sql: dynamic ? null : sql,
      callee: '.query',
      summary: dynamic ? `dynamic:${hasInterpolation ? 'template' : 'concatenation'}` : sha8(sql),
    });
  }
  return out;
}

// ---------- AST 词法作用域追踪引擎（Item 13） ----------

function containsQueryCall(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression') {
    const prop = node.callee.property;
    if (!node.callee.computed && prop && prop.type === 'Identifier' && prop.name === 'query') {
      return true;
    }
  }
  if (node.type === 'MemberExpression' && !node.computed && node.property && node.property.name === 'query') {
    return true;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) {
        if (containsQueryCall(child)) return true;
      }
    } else if (val && typeof val === 'object' && val.type) {
      if (containsQueryCall(val)) return true;
    }
  }
  return false;
}

// 判断一个函数声明/表达式是否返回 SQL 执行函数（如 executorOf(tx) => (sql, params) => tx.query(sql, params)）
function isSqlExecutorFactory(fnNode) {
  if (!fnNode || !fnNode.body) return false;
  let returnsCallableWithQuery = false;
  function scan(node) {
    if (!node || typeof node !== 'object' || returnsCallableWithQuery) return;
    if (node.type === 'ReturnStatement' && node.argument) {
      const arg = node.argument;
      if ((arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') && containsQueryCall(arg)) {
        returnsCallableWithQuery = true;
        return;
      }
      if (arg.type === 'CallExpression' && arg.callee && arg.callee.type === 'MemberExpression'
        && arg.callee.property && arg.callee.property.name === 'bind' && containsQueryCall(arg.callee.object)) {
        returnsCallableWithQuery = true;
        return;
      }
      if (arg.type === 'ConditionalExpression' && (containsQueryCall(arg.consequent) || containsQueryCall(arg.alternate))) {
        returnsCallableWithQuery = true;
        return;
      }
    }
    if (node !== fnNode && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')) {
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) val.forEach(scan);
      else if (val && typeof val === 'object' && val.type) scan(val);
    }
  }
  if (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement') {
    if ((fnNode.body.type === 'ArrowFunctionExpression' || fnNode.body.type === 'FunctionExpression') && containsQueryCall(fnNode.body)) {
      return true;
    }
  }
  scan(fnNode.body);
  return returnsCallableWithQuery;
}

// 判断一个函数是否是直接执行 SQL 的包装函数：如 function runQuery(sql, params) { return pool.query(sql, params); }
function isDirectSqlWrapper(fnNode) {
  if (!fnNode || !fnNode.params || fnNode.params.length < 1) return false;
  const firstParam = fnNode.params[0];
  if (!firstParam || firstParam.type !== 'Identifier') return false;
  const paramName = firstParam.name;
  let passesFirstParamToQuery = false;
  function scan(node) {
    if (!node || typeof node !== 'object' || passesFirstParamToQuery) return;
    if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
      && !node.callee.computed && node.callee.property && node.callee.property.name === 'query'
      && node.arguments && node.arguments[0] && node.arguments[0].type === 'Identifier'
      && node.arguments[0].name === paramName) {
      passesFirstParamToQuery = true;
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) val.forEach(scan);
      else if (val && typeof val === 'object' && val.type) scan(val);
    }
  }
  scan(fnNode.body);
  return passesFirstParamToQuery;
}

function isQueryBindExpression(node, lookup) {
  if (!node) return false;
  // executor.query.bind(executor)
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
    && !node.callee.computed && node.callee.property && node.callee.property.name === 'bind'
    && node.callee.object && node.callee.object.type === 'MemberExpression'
    && !node.callee.object.computed && node.callee.object.property && node.callee.object.property.name === 'query') {
    return true;
  }
  // typeof executor === 'function' ? executor : executor.query.bind(executor)
  if (node.type === 'ConditionalExpression') {
    return isQueryBindExpression(node.consequent, lookup) || isQueryBindExpression(node.alternate, lookup);
  }
  // (sql, params) => tx.query(sql, params)
  if ((node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') && isDirectSqlWrapper(node)) {
    return true;
  }
  // exec = executorOf(tx)
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'Identifier') {
    const binding = lookup(node.callee.name);
    if (binding && binding.kind === 'executor_factory') return true;
  }
  // alias = existingExec
  if (node.type === 'Identifier') {
    const binding = lookup(node.name);
    if (binding && binding.kind === 'sql_executor') return true;
  }
  return false;
}

// 静态还原表达式：返回
//   { kind: 'static', values: [string] }
//   { kind: 'finite_enum', values: [string, ...] }
//   { kind: 'dynamic', reason: 'template' | 'concatenation' | 'transform' | 'variable', sampleText: string }
//   { kind: 'non_sql' }
function resolveSqlExpr(node, lookup, depth = 0) {
  if (!node || depth > 8) return { kind: 'manual_review', reason: 'manual_review' };

  if (node.type === 'Literal') {
    if (typeof node.value === 'string') return { kind: 'static', values: [node.value] };
    return { kind: 'non_sql' };
  }

  if (node.type === 'TemplateLiteral') {
    if (!node.expressions || node.expressions.length === 0) {
      const val = node.quasis.map(q => (q.value && q.value.cooked != null ? q.value.cooked : q.value.raw)).join('');
      return { kind: 'static', values: [val] };
    }
    // 尝试将模板中的纯常量插值还原（例如 ${MIDDLE_AGGREGATE_ARRAY_SQL}）；
    // 多个相互关联的三元条件不做笛卡尔积拼接，避免构造出运行时不可能出现的非法组合。
    let canResolveAll = true;
    let enumExprCount = 0;
    let combined = [''];
    for (let i = 0; i < node.quasis.length; i += 1) {
      const qVal = node.quasis[i].value && node.quasis[i].value.cooked != null
        ? node.quasis[i].value.cooked : node.quasis[i].value.raw;
      combined = combined.map(s => s + qVal);
      if (i < node.expressions.length) {
        const sub = resolveSqlExpr(node.expressions[i], lookup, depth + 1);
        if (sub.kind === 'finite_enum') enumExprCount += 1;
        if ((sub.kind === 'static' || (sub.kind === 'finite_enum' && enumExprCount <= 1))
          && sub.values.length <= 4 && combined.length * sub.values.length <= 8) {
          const next = [];
          for (const prefix of combined) {
            for (const part of sub.values) next.push(prefix + part);
          }
          combined = next;
        } else {
          canResolveAll = false;
          break;
        }
      }
    }
    if (canResolveAll) {
      return { kind: combined.length > 1 ? 'finite_enum' : 'static', values: combined };
    }
    const lead = node.quasis[0] && node.quasis[0].value ? (node.quasis[0].value.cooked || node.quasis[0].value.raw) : '';
    return { kind: 'dynamic', reason: 'template', sampleText: lead };
  }

  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = resolveSqlExpr(node.left, lookup, depth + 1);
    const right = resolveSqlExpr(node.right, lookup, depth + 1);
    if ((left.kind === 'static' || left.kind === 'finite_enum') && (right.kind === 'static' || right.kind === 'finite_enum')) {
      const values = [];
      for (const l of left.values) {
        for (const r of right.values) values.push(l + r);
      }
      if (values.length <= 8) {
        return { kind: values.length > 1 ? 'finite_enum' : 'static', values };
      }
    }
    const sample = (left.values && left.values[0]) || left.sampleText || '';
    return { kind: 'dynamic', reason: 'concatenation', sampleText: sample };
  }

  if (node.type === 'ConditionalExpression') {
    const cons = resolveSqlExpr(node.consequent, lookup, depth + 1);
    const alt = resolveSqlExpr(node.alternate, lookup, depth + 1);
    if ((cons.kind === 'static' || cons.kind === 'finite_enum') && (alt.kind === 'static' || alt.kind === 'finite_enum')) {
      const merged = [...cons.values, ...alt.values];
      if (merged.length <= 8) return { kind: 'finite_enum', values: merged };
    }
    const sample = (cons.values && cons.values[0]) || (alt.values && alt.values[0]) || cons.sampleText || alt.sampleText || '';
    return { kind: 'dynamic', reason: 'conditional', sampleText: sample };
  }

  if (node.type === 'Identifier') {
    const binding = lookup(node.name);
    if (!binding) return { kind: 'manual_review', reason: 'manual_review' };
    if (binding.kind === 'const_expr' && binding.expr) {
      return resolveSqlExpr(binding.expr, lookup, depth + 1);
    }
    if (binding.kind === 'mutable_sql') {
      return { kind: 'dynamic', reason: binding.reason || 'variable', sampleText: binding.sampleText || '' };
    }
    return { kind: 'manual_review', reason: 'manual_review' };
  }

  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression'
    && !node.callee.computed && node.callee.property) {
    const method = node.callee.property.name;
    // ['SELECT ...', 'FROM ...'].join('\n')
    if (method === 'join' && node.callee.object && node.callee.object.type === 'ArrayExpression') {
      const sepArg = node.arguments[0];
      const sep = sepArg && sepArg.type === 'Literal' && typeof sepArg.value === 'string' ? sepArg.value : ',';
      const parts = [];
      let allStatic = true;
      for (const el of node.callee.object.elements) {
        const res = resolveSqlExpr(el, lookup, depth + 1);
        if (res.kind === 'static' && res.values.length === 1) parts.push(res.values[0]);
        else { allStatic = false; break; }
      }
      if (allStatic) return { kind: 'static', values: [parts.join(sep)] };
      return { kind: 'dynamic', reason: 'concatenation', sampleText: parts.join(sep) };
    }
    if (method === 'trim' || method === 'replace' || method === 'replaceAll') {
      const base = resolveSqlExpr(node.callee.object, lookup, depth + 1);
      if (method === 'trim' && (base.kind === 'static' || base.kind === 'finite_enum')) {
        return { kind: base.kind, values: base.values.map(v => v.trim()) };
      }
      const sample = (base.values && base.values[0]) || base.sampleText || '';
      return { kind: 'dynamic', reason: 'transform', sampleText: sample };
    }
  }

  if (node.type === 'ObjectExpression') {
    // client.query({ text: 'SELECT ...', values: [...] })
    const textProp = (node.properties || []).find(p => p.type === 'Property'
      && ((p.key.type === 'Identifier' && p.key.name === 'text') || (p.key.type === 'Literal' && p.key.value === 'text')));
    if (textProp) return resolveSqlExpr(textProp.value, lookup, depth + 1);
    return { kind: 'manual_review', reason: 'manual_review' };
  }

  return { kind: 'manual_review', reason: 'manual_review' };
}

function extractFromSource(source, file) {
  if (!acorn) return extractWithRegex(source, file);
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true,
      allowReturnOutsideFunction: true,
    });
  } catch (_) {
    return extractWithRegex(source, file);
  }

  const out = [];
  const seen = new Set();
  const scopes = [new Map()];
  const fnStack = ['(module-scope)'];

  function currentScope() { return scopes[scopes.length - 1]; }
  function lookup(name) {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      if (scopes[i].has(name)) return scopes[i].get(name);
    }
    return null;
  }

  function record(entry) {
    const dedupeKey = `${entry.file}:${entry.line}:${entry.fn}:${entry.summary}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push(entry);
  }

  // 预扫描同一块内的顶层 function 声明（提升 hoisting，确保调用在前、声明在后的 executorOf 也能识别）
  function hoistFunctions(stmts) {
    if (!Array.isArray(stmts)) return;
    for (const stmt of stmts) {
      if (stmt && stmt.type === 'FunctionDeclaration' && stmt.id && stmt.id.name) {
        if (isSqlExecutorFactory(stmt)) {
          currentScope().set(stmt.id.name, { kind: 'executor_factory' });
        } else if (isDirectSqlWrapper(stmt)) {
          currentScope().set(stmt.id.name, { kind: 'sql_executor' });
        } else {
          // 显式记录非 SQL 局部函数，屏蔽外层同名（例如局部 function exec() {}）
          currentScope().set(stmt.id.name, { kind: 'non_sql_fn' });
        }
      }
    }
  }

  function handleCall(node) {
    const callee = node.callee;
    let calleeLabel = null;
    if (callee && callee.type === 'MemberExpression' && !callee.computed
      && callee.property && callee.property.type === 'Identifier' && callee.property.name === 'query') {
      // 排除明显非 SQL 对象（例如 url.query / document.query 等，保留 pool/client/tx/runner/db/executor 等）
      calleeLabel = '.query';
    } else if (callee && callee.type === 'Identifier') {
      const binding = lookup(callee.name);
      if (binding && binding.kind === 'sql_executor') {
        calleeLabel = callee.name;
      }
    }
    if (!calleeLabel) return;
    const firstArg = node.arguments && node.arguments[0];
    if (!firstArg) return;

    const resolved = resolveSqlExpr(firstArg, lookup);
    const line = (node.loc && node.loc.start && node.loc.start.line) || 1;
    const fn = fnStack[fnStack.length - 1] || '(module-scope)';

    if (resolved.kind === 'static' || resolved.kind === 'finite_enum') {
      const validValues = resolved.values
        .map(v => String(v || '').trim())
        .filter(v => v && STATEMENT_START.test(v));
      if (!validValues.length) return;
      for (const sql of validValues) {
        record({
          file,
          line,
          fn,
          classification: resolved.kind,
          dynamic: false,
          reason: null,
          sql,
          callee: calleeLabel,
          summary: sha8(sql),
        });
      }
      return;
    }

    if (resolved.kind === 'dynamic') {
      const sample = String(resolved.sampleText || '').trim();
      // 如果动态拼接开头已知不是 SQL（如普通字符串、日志、非 DML 文本），并且不是已知 SQL 包装变量，跳过非 SQL
      if (sample && !STATEMENT_START.test(sample) && !/^\s*(create|alter|drop|truncate|set|begin|commit|rollback|deallocate|prepare)\b/i.test(sample)) {
        return;
      }
      if (sample && /^\s*(create|alter|drop|truncate|set|begin|commit|rollback|deallocate|prepare)\b/i.test(sample)) {
        return;
      }
      record({
        file,
        line,
        fn,
        classification: 'dynamic',
        dynamic: true,
        reason: resolved.reason || 'variable',
        sql: null,
        callee: calleeLabel,
        summary: `dynamic:${resolved.reason || 'variable'}:${line}`,
      });
      return;
    }

    if (resolved.kind === 'manual_review') {
      // 忽略直接把形参 sql 转发给 .query(sql, params) 的薄包装函数内部转发点（如 executorOf 内部）
      if (firstArg.type === 'Identifier') {
        const b = lookup(firstArg.name);
        if (b && b.kind === 'param') return;
      }
      record({
        file,
        line,
        fn,
        classification: 'manual_review',
        dynamic: true,
        reason: 'manual_review',
        sql: null,
        callee: calleeLabel,
        summary: `manual_review:${line}`,
      });
    }
  }

  function visit(node) {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'Program') {
      hoistFunctions(node.body);
      node.body.forEach(visit);
      return;
    }

    if (node.type === 'BlockStatement') {
      scopes.push(new Map());
      hoistFunctions(node.body);
      node.body.forEach(visit);
      scopes.pop();
      return;
    }

    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const name = (node.id && node.id.name) || null;
      if (name) fnStack.push(name);
      scopes.push(new Map());
      for (const param of (node.params || [])) {
        if (param.type === 'Identifier') currentScope().set(param.name, { kind: 'param' });
        else if (param.type === 'AssignmentPattern' && param.left && param.left.type === 'Identifier') {
          currentScope().set(param.left.name, { kind: 'param' });
        }
      }
      if (node.body && node.body.type === 'BlockStatement') {
        hoistFunctions(node.body.body);
        node.body.body.forEach(visit);
      } else {
        visit(node.body);
      }
      scopes.pop();
      if (name) fnStack.pop();
      return;
    }

    if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        if (decl.id && decl.id.type === 'ObjectPattern' && decl.init
          && decl.init.type === 'CallExpression' && decl.init.callee && decl.init.callee.type === 'Identifier'
          && decl.init.callee.name === 'require' && decl.init.arguments && decl.init.arguments[0]
          && decl.init.arguments[0].type === 'Literal' && typeof decl.init.arguments[0].value === 'string'
          && decl.init.arguments[0].value.startsWith('.')) {
          const reqSpec = decl.init.arguments[0].value;
          const baseDir = path.dirname(path.join(ROOT, file));
          const candidates = [reqSpec, reqSpec + '.js', path.join(reqSpec, 'index.js')].map((c) => path.resolve(baseDir, c));
          const targetFile = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
          if (targetFile) {
            let targetAst = null;
            try {
              const targetSrc = fs.readFileSync(targetFile, 'utf8');
              targetAst = acorn.parse(targetSrc, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
            } catch (_) { targetAst = null; }
            if (targetAst && Array.isArray(targetAst.body)) {
              const factoryNames = new Set();
              for (const stmt of targetAst.body) {
                if (stmt.type === 'FunctionDeclaration' && stmt.id && stmt.id.name && isSqlExecutorFactory(stmt)) {
                  factoryNames.add(stmt.id.name);
                }
              }
              for (const prop of decl.id.properties) {
                if (prop && prop.type === 'Property' && prop.key && prop.value && prop.value.type === 'Identifier') {
                  const keyName = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
                  if (factoryNames.has(keyName)) {
                    currentScope().set(prop.value.name, { kind: 'executor_factory' });
                  }
                }
              }
            }
          }
          continue;
        }
        if (decl.id && decl.id.type === 'Identifier') {
          const varName = decl.id.name;
          const init = decl.init;
          if (!init) {
            currentScope().set(varName, { kind: 'other' });
          } else if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && isSqlExecutorFactory(init)) {
            currentScope().set(varName, { kind: 'executor_factory' });
          } else if (isQueryBindExpression(init, lookup)) {
            currentScope().set(varName, { kind: 'sql_executor' });
          } else if (node.kind === 'const') {
            currentScope().set(varName, { kind: 'const_expr', expr: init });
          } else {
            const initRes = resolveSqlExpr(init, lookup);
            const sampleText = (initRes.values && initRes.values[0]) || initRes.sampleText || '';
            currentScope().set(varName, { kind: 'mutable_sql', reason: 'variable', sampleText });
          }
          if (init && (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression')) {
            fnStack.push(varName);
            visit(init);
            fnStack.pop();
            continue;
          }
        }
        if (decl.init) visit(decl.init);
      }
      return;
    }

    if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'Identifier') {
      const existing = lookup(node.left.name);
      if (existing && (existing.kind === 'const_expr' || existing.kind === 'mutable_sql')) {
        existing.kind = 'mutable_sql';
        if (node.operator === '+=') existing.reason = 'concatenation';
      }
    }

    if (node.type === 'CallExpression') {
      handleCall(node);
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) val.forEach(visit);
      else if (val && typeof val === 'object' && val.type) visit(val);
    }
  }

  visit(ast);
  return out;
}

function collectFilesInDir(absDir, relPrefix, allowSubdirs) {
  const files = [];
  if (!fs.existsSync(absDir)) return files;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (allowSubdirs && entry.name !== 'migrations') {
        files.push(...collectFilesInDir(path.join(absDir, entry.name), path.posix.join(relPrefix, entry.name), true));
      }
      continue;
    }
    if (!entry.name.endsWith('.js')) continue;
    files.push({
      abs: path.join(absDir, entry.name),
      rel: path.posix.join(relPrefix, entry.name),
    });
  }
  return files;
}

function collectStatements(dirs = DEFAULT_DIRS, root = ROOT) {
  const statements = [];
  for (const dir of dirs) {
    const abs = path.join(root, dir);
    const norm = dir.split(path.sep).join('/');
    // repositories 支持按业务域拆分子目录；server/db 不递归进 migrations（DDL 不可 PREPARE）。
    const allowSubdirs = norm.endsWith('/repositories') || norm === 'server/repositories' || norm.includes('/repositories/');
    const files = collectFilesInDir(abs, norm, allowSubdirs);
    for (const f of files) {
      const source = fs.readFileSync(f.abs, 'utf8');
      statements.push(...extractFromSource(source, f.rel));
    }
  }
  return statements;
}

// PREPARE 只让数据库做语法/名称/类型解析：不产生行、不写数据，也不需要真实参数值。
async function prepareStatements(client, statements) {
  const passed = [];
  const failed = [];
  let index = 0;
  for (const statement of statements) {
    if (statement.dynamic || !statement.sql) continue;
    index += 1;
    const name = 'acceptance_sql_' + index;
    try {
      await client.query(`PREPARE ${name} AS ${statement.sql}`);
      passed.push({
        file: statement.file,
        line: statement.line,
        fn: statement.fn,
        classification: statement.classification || 'static',
        callee: statement.callee || '.query',
      });
    } catch (error) {
      failed.push({
        file: statement.file,
        line: statement.line,
        fn: statement.fn,
        classification: statement.classification || 'static',
        callee: statement.callee || '.query',
        code: error.code || 'unknown',
        message: String(error.message || error).slice(0, 300),
      });
    }
  }
  await client.query('DEALLOCATE ALL').catch(() => {});
  return { passed, failed };
}

function loadKnownFailures(file = KNOWN_FAILURES_PATH) {
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data.items) ? data.items : [];
  } catch (error) {
    throw new Error('已登记失败清单无法解析：' + error.message);
  }
}

function keyOf(item) {
  return `${item.file}:${item.line}`;
}

function compareWithKnown(failed, known) {
  const knownKeys = new Set(known.map(keyOf));
  const actualKeys = new Set(failed.map(keyOf));
  return {
    unexpected: failed.filter(item => !knownKeys.has(keyOf(item))),
    stale: known.filter(item => !actualKeys.has(keyOf(item))),
  };
}

function summarize(statements, result) {
  const byClassification = { static: 0, finite_enum: 0, dynamic: 0, manual_review: 0 };
  const byFile = {};
  for (const item of statements) {
    const cls = item.classification || (item.dynamic ? 'dynamic' : 'static');
    byClassification[cls] = (byClassification[cls] || 0) + 1;
    if (!byFile[item.file]) {
      byFile[item.file] = { total: 0, static: 0, finite_enum: 0, dynamic: 0, manual_review: 0 };
    }
    byFile[item.file].total += 1;
    byFile[item.file][cls] = (byFile[item.file][cls] || 0) + 1;
  }
  const preparable = statements.filter(item => !item.dynamic && item.sql).length;
  const dynamicCount = statements.filter(item => item.dynamic).length;
  return {
    scannedFiles: new Set(statements.map(item => item.file)).size,
    statements: statements.length,
    preparable,
    dynamic: dynamicCount,
    passed: result.passed.length,
    failed: result.failed.length,
    byClassification,
    byFile,
  };
}

async function main(argv) {
  const args = argv.slice(2);
  const getValue = flag => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : null;
  };
  const quiet = args.includes('--quiet');
  const outputPath = getValue('--json');
  const dirs = getValue('--dirs') ? getValue('--dirs').split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_DIRS;

  require('dotenv').config({ path: path.join(ROOT, '.env'), override: false });
  const { Client } = require('pg');
  const database = process.env.PGPREPAREDB || process.env.PGTESTDATABASE || process.env.PGDATABASE;
  if (!database) throw new Error('缺少数据库配置：请设置 PGTESTDATABASE 或 PGDATABASE');
  if (!/test|ci|accept/i.test(database)) {
    throw new Error(`拒绝在非隔离库上运行：${database}（这条命令只做解析，但仍不允许连业务库）`);
  }

  const statements = collectStatements(dirs);
  if (!statements.length) throw new Error('没有扫描到任何 SQL 语句，检查目录参数');

  const client = new Client({
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || '',
    database,
  });
  await client.connect();
  let result;
  try {
    result = await prepareStatements(client, statements);
  } finally {
    await client.end().catch(() => {});
  }

  const known = loadKnownFailures();
  const { unexpected, stale } = compareWithKnown(result.failed, known);
  const report = {
    generatedAt: new Date().toISOString(),
    database,
    dirs,
    summary: summarize(statements, result),
    unexpected,
    stale,
    failed: result.failed,
    dynamicStatements: statements
      .filter(item => item.dynamic)
      .map(item => ({
        file: item.file,
        line: item.line,
        fn: item.fn,
        classification: item.classification || 'dynamic',
        reason: item.reason,
        callee: item.callee || '.query',
      })),
  };

  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (!quiet) {
    const s = report.summary;
    console.log(`扫描 ${s.scannedFiles} 个文件 / ${s.statements} 条 SQL：可静态校验 ${s.preparable} 条（static=${s.byClassification.static}, finite_enum=${s.byClassification.finite_enum}），动态/待验 ${s.dynamic} 条（dynamic=${s.byClassification.dynamic}, manual_review=${s.byClassification.manual_review}）`);
    console.log(`可解析 ${s.passed} 条，解析失败 ${s.failed} 条（已登记 ${known.length} 条）`);
    if (unexpected.length) {
      console.log('未登记的解析失败（视为回归）：');
      unexpected.forEach(item => console.log(`  ${item.file}:${item.line} [${item.code}] ${item.fn} —— ${item.message}`));
    }
    if (stale.length) {
      console.log('已登记但本次通过（请同步删除 governance/repository-sql-known-failures.json 中的登记）：');
      stale.forEach(item => console.log(`  ${item.file}:${item.line} ${item.fn}`));
    }
    if (outputPath) console.log('报告已写入：' + outputPath);
  }
  return unexpected.length || stale.length ? 1 : 0;
}

module.exports = {
  collectStatements,
  extractFromSource,
  prepareStatements,
  compareWithKnown,
  loadKnownFailures,
  summarize,
  DEFAULT_DIRS,
  KNOWN_FAILURES_PATH,
};

if (require.main === module) {
  main(process.argv)
    .then(code => process.exit(code))
    .catch(error => {
      console.error('数据层 SQL 可执行性验收失败：' + (error && error.message));
      process.exit(2);
    });
}
