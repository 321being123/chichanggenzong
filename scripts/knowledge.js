'use strict';

// 所有结果从本次 checkout 生成。无缓存，不连接生产或依赖个人记忆。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { globMatches } = require('./knowledge-paths');
const { checkDocuments, prose } = require('./knowledge-documents');
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (root, file) => JSON.parse(read(root, file));
const git = (root, ...args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024
});
const unique = items => [...new Set(items)];
const fold = text => text.toLowerCase().replace(/\s+/g, '');
const list = (root, pattern) => unique(git(root, 'ls-files', '-z', '--cached', '--others',
  '--exclude-standard', '--', pattern).split('\0').filter(f => f && fs.existsSync(path.join(root, f))));

function matchRoutes(map, text = '', files = []) {
  const question = fold(text);
  return map.routes.flatMap(route => {
    // 只屏蔽特定词组中的泛词，保留同一句中独立出现的业务词。
    let subject = question;
    for (const phrase of route.excludePhrases || []) subject = subject.replaceAll(fold(phrase), ' ');
    const keywords = (route.keywords || []).filter(k => subject.includes(fold(k)));
    const paths = files.filter(f => route.paths.some(p => globMatches(p, f)));
    if (!keywords.length && !paths.length) return [];
    return [{ ...route, matchedKeywords: keywords, matchedFiles: paths }];
  }).sort((a, b) => Number(!!b.matchedFiles.length) - Number(!!a.matchedFiles.length)
    || Math.max(0, ...b.matchedKeywords.map(k => k.length)) - Math.max(0, ...a.matchedKeywords.map(k => k.length)));
}

function evaluate(map, questions) {
  const errors = [];
  if (!Array.isArray(questions) || !questions.length) return ['检索题库不能为空'];
  for (const q of questions) {
    const routes = matchRoutes(map, q.question, q.files);
    const has = id => routes.some(r => r.id === id);
    for (const id of q.expect) if (!has(id)) errors.push(q.question + ' 漏选 ' + id);
    for (const id of q.reject || []) if (has(id)) errors.push(q.question + ' 误选 ' + id);
    for (const [file, heading] of q.locate || []) {
      if (!routes.some(r => r.read.includes(file) && (!heading || r.readSections?.[file]?.includes(heading)))) {
        errors.push(q.question + ' 未定位 ' + file + ' ' + (heading || ''));
      }
    }
  }
  return errors;
}

function trace(root, { rule, incident, files = [], related = [] }) {
  const file = 'governance/rule-traceability.json';
  const all = fs.existsSync(path.join(root, file)) ? json(root, file).rules : [];
  const rules = all.filter(r => rule ? r.id === rule : related.includes(r.id) || files.includes(r.implementation.file)
    || r.tests.some(t => files.includes(t.file)));
  if (rule && !rules.length) throw Error('规则未登记 ' + rule);
  const evidence = [];
  if (incident || rule) {
    if (incident && !/^INC-\d{4}(?:-.+)?$/.test(incident)) throw Error('事故编号格式应为 INC-0001');
    for (const name of list(root, 'docs/*.md')) {
      if (incident && name.startsWith('docs/incidents/' + incident) && (name.includes(incident + '-') || name.endsWith(incident + '.md'))) {
        evidence.push({ file: name, line: 1 });
      } else if (rule) {
        const n = prose(read(root, name)).findIndex(l => l.includes(rule));
        if (n >= 0) evidence.push({ file: name, line: n + 1 });
      }
    }
    if (incident && !evidence.length) throw Error('事故未登记 ' + incident);
  }
  // 只跟一跳有锚点的发布证据，保留出处，不把引用解释成验收。
  const receipts = new Set();
  for (const e of evidence) {
    const text = read(root, e.file);
    const start = e.line - 1;
    const lines = text.split(/\r?\n/);
    const section = incident ? text : lines.slice(Math.max(0, start - 5), start + 6).join('\n');
    for (const [, file, anchor] of section.matchAll(/\]\(([^()\s#]*?(?:releases\/\d{4}-\d{2}|生产部署历史记录_截至\d{8})\.md)#([^)]+)\)/g)) {
      receipts.add(path.posix.join(path.posix.dirname(e.file), file) + '#' + anchor);
    }
  }
  return { rules, evidence, receipts: [...receipts] };
}

function query(root, options) {
  const map = json(root, 'governance/knowledge-map.json');
  const files = new Set(options.files || []);
  if (options.diff || options.base) {
    for (const f of require('./check-knowledge').workingTreeFiles(root)) files.add(f);
    if (options.base) {
      const base = git(root, 'rev-parse', '--verify', '--end-of-options', options.base + '^{commit}').trim();
      for (const f of git(root, 'diff', '--no-renames', '--name-only', '-z', base + '...HEAD').split('\0')) if (f) files.add(f);
    }
  }
  const related = (map.ruleTopics || []).filter(t => t.phrases.some(p => fold(options.text || '').includes(fold(p))))
    .map(t => t.id);
  const { rules, evidence, receipts } = trace(root, { ...options, related, files: [...files] });
  const targets = unique([...files, ...rules.map(r => r.implementation.file),
    ...evidence.map(e => e.file).filter(f => f.startsWith('docs/incidents/'))]);
  const hits = matchRoutes(map, options.text, targets);
  const read = new Map();
  for (const r of hits) {
    for (const file of r.read) {
      read.set(file, unique([...(read.get(file) || []), ...(r.readSections?.[file] || [])]));
    }
  }
  const intent = options.incident ? '事故' : options.rule ? '规则' : options.diff || options.base ? '差异'
    : options.text?.match(/归档|交接|部署|发布|设计|排错|修复|开发|修改/)?.[0] || '查询';
  return {
    intent, files: [...files],
    routes: hits.map(r => ({ id: r.id, risk: r.risk, keywords: r.matchedKeywords, files: r.matchedFiles })),
    read: [...read].map(([file, sections]) => ({ file, sections })),
    update: unique(hits.filter(r => r.matchedFiles.some(f => files.has(f))).flatMap(r => r.update)),
    checks: unique(hits.flatMap(r => r.checks || [])), expandOn: unique(hits.flatMap(r => r.expandOn || [])),
    review: reviewChanges(map, [...files]), rules, evidence, receipts
  };
}

function reviewChanges(map, files) {
  return (map.reviewOnChange || []).flatMap(item => {
    const sources = files.filter(f => item.paths.some(p => globMatches(p, f)));
    return sources.length ? [{ file: item.file, sources, changed: files.includes(item.file) }] : [];
  });
}

function health(root, options = {}) {
  const map = json(root, 'governance/knowledge-map.json');
  const markdown = list(root, 'docs/*.md');
  const report = checkDocuments(root, [...markdown, 'AGENTS.md']);
  const cases = 'governance/knowledge-cases.json';
  const questions = fs.existsSync(path.join(root, cases)) ? json(root, cases) : [];
  if (questions.length) report.errors.push(...evaluate(map, questions));
  report.questions = questions.length;
  const rules = 'governance/rule-traceability.json';
  const tracked = fs.existsSync(path.join(root, rules)) ? json(root, rules).rules : [];
  for (const r of tracked) {
    for (const f of unique([r.implementation.file, ...r.tests.map(t => t.file)])) {
      if (!fs.existsSync(path.join(root, f))) report.errors.push(r.id + ' 依据缺失 ' + f);
    }
  }
  const counts = new Map();
  const history = git(root, 'log', '--no-merges', '-100', '--format=', '--name-only', '-z', '--no-renames');
  for (const f of history.split('\0')) if (f.endsWith('.md')) counts.set(f, (counts.get(f) || 0) + 1);
  report.hotspots = [...counts].map(([file, count]) => ({ file, count })).sort((a,b) => b.count - a.count).slice(0, 10);
  for (const t of map.ruleTopics || []) {
    if (!tracked.some(r => r.id === t.id)) report.errors.push('主题引用未知规则 ' + t.id);
  }
  report.review = query(root, { diff: true, base: options.base }).review;
  report.markdown = markdown.length;
  report.unrouted = report.tasks.filter(t => !matchRoutes(map, '', [t.file]).length).map(t => t.file);
  return report;
}

function display(mode, result, asJson) {
  if (asJson) return console.log(JSON.stringify(result, null, 2));
  const show = (label, values) => { if (values.length) console.log(label + '\n  ' + values.join('\n  ')); };
  if (mode === 'health') {
    console.log(`文档 ${result.markdown}，活动目录 ${result.tasks.length}，未路由 ${result.unrouted.length}，定位样本 ${result.questions}`);
    const phases = new Map();
    for (const t of result.tasks) {
      const key = t.phase.match(/^(已整合待发布|已部署待验收|已验收|待整合|开发中|待核验)/)?.[0] || '其他旧格式';
      phases.set(key, (phases.get(key) || 0) + 1);
    }
    show('任务卡声明（非发布裁决）', [...phases].map(([key, n]) => n + ' ' + key.slice(0, 48)));
    show('最近最多 100 次非合并提交的文档热点', result.hotspots.map(h => h.count + ' ' + h.file));
    show('错误', result.errors);
    show('人工复核', [...result.warnings, ...result.unrouted]);
  } else {
    console.log(result.intent + ' · ' + (result.routes.map(r => r.id).join(' / ') || '未命中路由，请按知识索引扩读'));
    show('阅读起点', result.read.map(r => r.file + ' ' + r.sections.join('、')));
    show('差异要求同步', result.update);
    show('相关检查', result.checks);
    show('扩读条件', result.expandOn);
    show('回执候选（需核对版本与范围）', result.receipts);
    show('实现与回归', result.rules.map(r => r.id + ' ' + r.title + '\n    ' + r.implementation.file + ' ' +
      r.implementation.symbol + '\n    ' + unique(r.tests.map(t => t.file)).join('、')));
    show('证据候选（同号须按完整主题核对）', result.evidence.map(e => e.file + ':' + e.line));
  }
  show('变更触发复核', result.review.map(r => r.file + (r.changed ? ' 已改，复核语义' : ' 待核对') + ' ← ' + r.sources.join('、')));
}

function main([mode, ...args]) {
  const options = { text: '' };
  while (args.length) {
    const arg = args.shift();
    if (['--diff','--json'].includes(arg)) options[arg.slice(2)] = true;
    else if (['--rule','--incident','--root','--files','--base'].includes(arg)) {
      const value = args.shift();
      if (!value || value.startsWith('--')) throw Error('缺少参数 ' + arg);
      options[arg.slice(2)] = arg === '--files' ? value.split(',').map(f => f.replace(/\\/g, '/')) : value;
    } else if (arg.startsWith('--')) throw Error('未知参数 ' + arg);
    else options.text += ' ' + arg;
  }
  const root = path.resolve(options.root || path.join(__dirname, '..'));
  if (!['query','health'].includes(mode) || (options.rule && options.incident)) throw Error('使用 query 或 health，每次只查一种编号');
  const result = mode === 'query' ? query(root, options) : health(root, options);
  display(mode, result, options.json);
  if (result.errors?.length) process.exitCode = 1;
}

module.exports = { evaluate, matchRoutes, query, trace, health, reviewChanges };
if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
