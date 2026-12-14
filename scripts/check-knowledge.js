#!/usr/bin/env node
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { normalize, globMatches } = require('./knowledge-paths');

const RELEASE_METADATA_FILES = new Set(['package.json', 'package-lock.json', 'CHANGELOG.md', 'public/changelog.json']);
// 专项 Skill 入口：仓库内版本化维护，缺失时不报错（旧分支/旧工作区仍可用），存在则严格校验。
const SKILL_ROOT = '.agents/skills';
const MIN_SKILL_DESCRIPTION = 12;
// 正文中以反引号标注的仓库文档路径才检查存在性；含占位符的模板路径跳过。
const SKILL_REFERENCE_PATTERN = /`((?:docs|governance|deploy|\.agents)\/[^`\s]*?\.(?:md|json)|AGENTS\.md)`/g;
const SKILL_REFERENCE_PLACEHOLDER = /(YYYY|MM|<|>|\*|\{|\})/;

function readGitFile(rootDir, relativePath) {
  const result = childProcess.spawnSync('git', ['show', `HEAD:${relativePath}`], {
    cwd: rootDir, encoding: 'utf8'
  });
  return result.status === 0 ? result.stdout : null;
}

function releaseFileHasRuntimeChange(rootDir, relativePath) {
  if (!['package.json', 'package-lock.json'].includes(relativePath)) return false;
  const currentPath = path.join(rootDir, relativePath);
  const baseText = readGitFile(rootDir, relativePath);
  if (!baseText || !fs.existsSync(currentPath)) return true;
  try {
    const current = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
    const base = JSON.parse(baseText);
    delete current.version;
    delete current.appVersion;
    delete base.version;
    delete base.appVersion;
    if (relativePath === 'package-lock.json') {
      if (current.packages && current.packages['']) delete current.packages[''].version;
      if (base.packages && base.packages['']) delete base.packages[''].version;
    }
    return JSON.stringify(current) !== JSON.stringify(base);
  } catch (_) {
    return true;
  }
}

function isReleaseMetadataOnly(rootDir, files) {
  const normalized = files.map(normalize).filter(Boolean);
  if (!normalized.length || !normalized.every(file => RELEASE_METADATA_FILES.has(file))) return false;
  return !normalized.some(file => releaseFileHasRuntimeChange(rootDir, file));
}

function loadMap(rootDir, errors) {
  const mapPath = path.join(rootDir, 'governance', 'knowledge-map.json');
  if (!fs.existsSync(mapPath)) {
    errors.push('缺少治理路由文件：governance/knowledge-map.json');
    return null;
  }
  try {
    const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    if (!Array.isArray(map.requiredFiles) || !Array.isArray(map.routes)) {
      errors.push('知识路由文件必须包含 requiredFiles 和 routes 数组。');
      return null;
    }
    return map;
  } catch (error) {
    errors.push(`知识路由文件不是合法 JSON：${error.message}`);
    return null;
  }
}

function collectEntryDocumentErrors(rootDir) {
  const errors = [];
  const entries = ['docs/知识索引.md', 'docs/技术架构.md', 'docs/生产部署流程.md'];
  const datedNote = /^(?:最后核对(?:日期)?[：:]\s*)?\d{4}-\d{2}-\d{2}/;
  const receiptStart = /^(?:发布回执|发布前记录|待发布补记|\d+\.\d+\.\d+\.\d+\s+(?:已|未|待)(?:发布|上线|部署))/;
  const releaseNote = /生产闭环|整合发布|发布回执|定版|(?:已|未|待)(?:发布|上线|部署)|\d+\.\d+\.\d+\.\d+/;
  for (const entry of entries) {
    const filePath = path.join(rootDir, entry);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8').trim().split(/\r?\n/);
    if (!/^#\s+\S/.test(lines[0])) {
      errors.push(`${entry} 必须以一级标题开始，历史记录请归档。`);
      continue;
    }
    for (const line of lines.slice(1)) {
      if (/^##\s/.test(line)) break;
      const text = line.trim().replace(/^(?:>\s*)?(?:[-*]\s+)?\**/, '');
      if (receiptStart.test(text) || (datedNote.test(text) && releaseNote.test(text))) {
        errors.push(`${entry} 的文首含版本流水，请写入发布历史或原任务记录。`);
        break;
      }
    }
  }
  return errors;
}

// ---------- readSections 标题校验（应用分层整改方案 7.1） ----------
// 逐个验证路由声明的完整 Markdown 标题：忽略代码围栏内示例，
// 统一空白并把尾部井号规范化，缺失时报 route ID、文件和标题。
function normalizeHeadingText(raw) {
  return String(raw).replace(/\s+/g, ' ').trim().replace(/\s*#+\s*$/, '').trim();
}

function extractHeadings(text) {
  const headings = new Set();
  let fenceMarker = null;
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim();
    const fence = trimmed.match(/^(```|~~~)/);
    if (fence) {
      if (!fenceMarker) fenceMarker = fence[1];
      else if (fence[1] === fenceMarker) fenceMarker = null;
      continue;
    }
    if (fenceMarker) continue;
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (!heading) continue;
    const text = normalizeHeadingText(heading[2]);
    if (text) headings.add(`${heading[1]} ${text}`);
  }
  return headings;
}

function normalizeHeadingReference(reference) {
  const match = String(reference).trim().match(/^(#{1,6})\s+(.*)$/);
  if (!match) return null;
  const text = normalizeHeadingText(match[2]);
  return text ? `${match[1]} ${text}` : null;
}

function collectReadSectionErrors(rootDir, map) {
  const errors = [];
  for (const route of map.routes) {
    const sections = route.readSections;
    if (!sections || typeof sections !== 'object') continue;
    for (const [file, headings] of Object.entries(sections)) {
      if (!Array.isArray(headings)) {
        errors.push(`路由「${route.id}」的 readSections.${file} 必须是标题数组。`);
        continue;
      }
      const absolute = path.join(rootDir, file);
      if (!fs.existsSync(absolute)) {
        errors.push(`路由「${route.id}」readSections 指向的文件不存在：${file}`);
        continue;
      }
      const available = extractHeadings(fs.readFileSync(absolute, 'utf8'));
      for (const heading of headings) {
        const normalized = normalizeHeadingReference(heading);
        if (!normalized) {
          errors.push(`路由「${route.id}」readSections 标题格式非法：${file} → ${heading}`);
          continue;
        }
        if (!available.has(normalized)) {
          errors.push(`路由「${route.id}」readSections 标题缺失：${file} → ${heading}`);
        }
      }
    }
  }
  return errors;
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!field) continue;
    let value = field[2].trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1);
    }
    fields[field[1]] = value;
  }
  return fields;
}

function collectSkillReferences(text) {
  const references = new Set();
  for (const match of text.matchAll(SKILL_REFERENCE_PATTERN)) {
    const reference = normalize(match[1]);
    if (SKILL_REFERENCE_PLACEHOLDER.test(reference)) continue;
    references.add(reference);
  }
  return [...references];
}

function collectVersionErrors(rootDir) {
  const errors = [];
  if (!fs.existsSync(path.join(rootDir, 'package.json'))) return errors;
  const readJson = relativePath => {
    try { return JSON.parse(fs.readFileSync(path.join(rootDir, relativePath), 'utf8')); }
    catch (error) { errors.push(`无法读取版本文件 ${relativePath}：${error.message}`); return null; }
  };
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  const changelog = readJson('public/changelog.json');
  let changelogMd = '';
  try { changelogMd = fs.readFileSync(path.join(rootDir, 'CHANGELOG.md'), 'utf8'); }
  catch (error) { errors.push(`无法读取版本文件 CHANGELOG.md：${error.message}`); }
  if (!pkg || !lock || !changelog || !changelogMd) return errors;
  const expected = pkg.appVersion;
  if (!expected || pkg.version !== expected) errors.push('package.json 的 version 与 appVersion 必须一致。');
  if (lock.version !== expected || !lock.packages || !lock.packages[''] || lock.packages[''].version !== expected) {
    errors.push('package-lock.json 的 version 与根包 version 必须和 package.json.appVersion 一致。');
  }
  if (!Array.isArray(changelog) || !changelog[0] || changelog[0].version !== expected) {
    errors.push('public/changelog.json 最新版本必须和 package.json.appVersion 一致。');
  }
  const markdownVersion = (changelogMd.match(/^##\s+[^\n]*·\s*([^\s]+)\s*$/m) || [])[1];
  if (markdownVersion !== expected) errors.push('CHANGELOG.md 最新版本必须和 package.json.appVersion 一致。');
  return errors;
}

function collectGeneratedMatrixErrors(rootDir) {
  // 纯知识路由单测只构造 docs/governance，不复制业务代码；没有任务定义时无需运行业务矩阵门禁。
  // 真实项目根目录必须同时具备任务定义和生成器，缺任一项都应直接报错。
  const definitionsPath = path.join(rootDir, 'server', 'services', 'jobDefinitions.js');
  if (!fs.existsSync(definitionsPath)) return [];
  const generatorPath = path.join(rootDir, 'scripts', 'generate-job-matrix.js');
  if (!fs.existsSync(generatorPath)) return ['缺少任务矩阵生成器：scripts/generate-job-matrix.js'];
  const result = childProcess.spawnSync(process.execPath, [generatorPath, '--check'], {
    cwd: rootDir, encoding: 'utf8'
  });
  if (result.status === 0) return [];
  return [`任务-接口-数据集矩阵与 JOB_DEFINITIONS 不一致：${String(result.stderr || result.stdout || '').trim()}`];
}

function collectTaskGovernanceImplementationErrors(rootDir) {
  const definitionsPath = path.join(rootDir, 'server', 'services', 'jobDefinitions.js');
  if (!fs.existsSync(definitionsPath)) return [];
  const read = relativePath => {
    const filePath = path.join(rootDir, relativePath);
    if (!fs.existsSync(filePath)) return '';
    let text = fs.readFileSync(filePath, 'utf8');
    // 分层整改后部分 SQL/实现已下沉到数据层：跨业务不变量的源码检查需同时覆盖对应仓储，
    // 否则「服务里必须有某段语句」的门槛会因为实现搬家而误报。
    const match = /^server\/(?:services|jobs)\/([A-Za-z0-9_]+)\.js$/.exec(relativePath.replace(/\\/g, '/'));
    if (match) {
      for (const name of [`${match[1]}Repository.js`, `${match[1]}DataRepository.js`]) {
        const repoPath = path.join(rootDir, 'server', 'repositories', name);
        if (fs.existsSync(repoPath)) text += `\n${fs.readFileSync(repoPath, 'utf8')}`;
      }
    }
    return text;
  };
  // R-6 迁移拆分后：migrations.js 只剩注册表，断言需覆盖 ./migrations/ 子模块全文
  const readService = base => {
    const dir = path.join(rootDir, 'server', 'services');
    let out = read('server/services/' + base + '.js');
    for (const suffix of ['Core', 'Store', 'Sync', 'Facts']) {
      const p = path.join(dir, base + suffix + '.js');
      if (fs.existsSync(p)) out += '\n' + fs.readFileSync(p, 'utf8');
    }
    return out;
  };
  const readMigrations = () => {
    const dir = path.join(rootDir, 'server', 'db', 'migrations');
    let out = read('server/db/migrations.js');
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).sort()) {
        if (f.endsWith('.js')) out += '\n' + fs.readFileSync(path.join(dir, f), 'utf8');
      }
    }
    return out;
  };
  const errors = [];
  const slots = read('server/services/jobScheduleSlots.js');
  const orchestrator = read('server/services/jobOrchestrator.js');
  const evidence = read('server/services/jobRecoveryEvidence.js');
  const runner = read('server/services/jobRunnerProcess.js');
  const externalGuard = read('server/services/externalCallGuard.js');
  const sourcePolicy = read('server/services/sourceEndpointPolicy.js');
  const hkexAnnouncement = read('server/services/hkexAnnouncement.js');
  const cninfoAnnouncement = read('server/services/cninfoAnnouncement.js');
  const stockAnalysis = read('server/services/stockAnalysis.js');
  const hkexIpo = readService('hkexIpo');
  const convertibleBondAnalysis = readService('convertibleBondAnalysis');
  const motiveService = read('server/services/convertibleBondRevisionMotiveService.js');
  const jobDefinitions = read('server/services/jobDefinitions.js');
  const migrations = readMigrations();
  const redemptionSync = read('server/services/convertibleBondRedemptionSync.js');
  const marketService = read('server/services/market.js');
  const stockFrontend = read('public/js/stock-analysis.js');
  const bondFrontend = read('public/js/bond-analysis.js');

  // 这些是跨业务不变量的最低实现门槛；事故测试仍可补充细节，但不能只靠事故编号保护。
  if (!/function continueSlot\(/.test(slots) || !/status='pending'/.test(slots) || !/attempt_count=GREATEST\(attempt_count-1,0\)/.test(slots)) {
    errors.push('任务续批必须使用 continueSlot，并恢复正常 attempt_count 语义。');
  }
  if (!/slotExternalCallsTotal/.test(slots) || !/slotExternalCallsLimit/.test(runner)) {
    errors.push('任务缺少槽位累计调用量与总止损实现。');
  }
  if (!/continuationRequired/.test(orchestrator) || !/pendingStages/.test(orchestrator)) {
    errors.push('任务缺少阶段级 partial 续跑编排。');
  }
  if (!/verifySlotRecoveryEvidence/.test(evidence)) {
    errors.push('任务缺少中立恢复证据服务。');
  }
  if (!/validateJobDefinitionSources/.test(jobDefinitions)
    || !/getRegisteredJobDefinition/.test(jobDefinitions)
    || !/JOB_DEFINITION_SOURCE/.test(jobDefinitions)) {
    errors.push('任务契约必须在默认值合并前提供原始配置审计，并为执行/恢复路径提供已注册任务查询。');
  }
  if (!/resolveDatasetPartitionDate/.test(slots)
    || !/partitionDatePolicy/.test(slots)
    || !/unknown_job_definition/.test(evidence)) {
    errors.push('任务数据集依赖必须消费 partitionDatePolicy，未知任务必须失败关闭。');
  }
  const alertMailer = read('server/services/jobAlertMailer.js');
  if (!/ALERT_EVIDENCE_POLICIES/.test(alertMailer)
    || !/api_name=\$2/.test(alertMailer)
    || /api_name=ANY\(\$2::text\[\]\)/.test(alertMailer)) {
    errors.push('告警必须使用证据策略注册表，并严格隔离具体接口与 source:* 通配作用域。');
  }
  if (!/ops\.external_circuits/.test(externalGuard) || !/recover_at/.test(externalGuard) || !/BUDGET_WAIT/.test(externalGuard)) {
    errors.push('外部 Guard 必须统一使用 ops.external_circuits、recover_at 和 BUDGET_WAIT。');
  }
  if (!/禁止自行设置内部分钟\/日限额/.test(sourcePolicy)) {
    errors.push('来源接口策略必须拒绝所有自行设置的内部分钟/日限额。');
  }
  if (/maxExternalCallsPerRun:\s*[1-9]\d*/.test(jobDefinitions)
    || /slotExternalCallsLimit:\s*[1-9]\d*/.test(jobDefinitions)
    || /dailyBudget:\s*[1-9]\d*/.test(jobDefinitions)
    || /modeExternalCallLimits:\s*\{[^}]*[1-9]\d*/.test(jobDefinitions)) {
    errors.push('任务契约不得写入无上游依据的调用数预算；使用官方接口策略、任务超时和无进展保护。');
  }
  if (!/ck_source_endpoint_no_internal_limits/.test(migrations)
    || !/ck_external_circuits_open_recover_at/.test(migrations)
    || !/160_rate_limit_recovery_backoff/.test(migrations)
    || !/rateLimitRecoverAt/.test(externalGuard)
    || !/临时熔断必须提供有效 recover_at/.test(externalGuard)) {
    errors.push('数据库必须禁止内部分钟/日限额，并保证所有 open 熔断都有 recover_at 和递增恢复退避。');
  }
  if (/HKEX_MAX_PAGES\s*=\s*\d+/.test(hkexAnnouncement) || /CNINFO_MAX_PAGES\s*=\s*\d+/.test(cninfoAnnouncement)
    || /maxPages\s*=\s*\d+|page\s*<=\s*5|pageNum\s*<=\s*20/.test(stockAnalysis)) {
    errors.push('公告采集适配器不得在业务函数内写死固定页数上限。');
  }
  if (/documents\.slice\(0,\s*3\)|uniqueParseDocuments\.slice\(0,\s*6\)/.test(hkexIpo)) {
    errors.push('招股书事实补全不得按固定文档数截断。');
  }
  if (/effectiveDefaultLimit|const defaultLimit = globalSync|limitValue = Math\.max\(1, Math\.min\(limit/.test(convertibleBondAnalysis)) {
    errors.push('可转债公告历史同步不得设置隐藏候选条数上限。');
  }
  if (/MAX_HOLDER_CALLS_PER_RUN|syncRevisionMotiveInputs\(\{ businessDate = null, limit = 2000/.test(motiveService)) {
    errors.push('下修动机输入不得设置来源接口级固定调用上限。');
  }
  if (!/convertible_bond_revision_motive_inputs_sync'[\s\S]*?maxExternalCallsPerRun:\s*null/.test(jobDefinitions)
    || /续批任务未声明槽位累计外部请求上限/.test(orchestrator)) {
    errors.push('下修动机输入不得按固定调用数截断，续批也不得因缺少臆造总量上限而永久阻塞。');
  }
  if (/retryFailed = false, limit = 2000|LIMIT \$4.*Math\.max\(1, Number\(limit\) \|\| 2000\)/.test(redemptionSync)) {
    errors.push('强赎公告重解析不得设置隐藏候选条数上限。');
  }
  if (/endsWith\('\.BJ'\)\)\.slice\(0,\s*1000\)/.test(marketService)) {
    errors.push('实时行情请求不得自行截断证券集合。');
  }
  if (/return stockAnalysisRefresh\(\)/.test(stockFrontend)
    || /response\.status===404&&!refresh[\s\S]*?return bondAnalysisLoad\(true/.test(bondFrontend)
    || /if \(payload\.needs_refresh\)[\s\S]*?return stockAnalysisRefresh\(\)/.test(stockFrontend)) {
    errors.push('分析页面读取不得在无快照或过期时自动触发外部刷新。');
  }
  return errors;
}

function collectJobContractErrors(rootDir) {
  const definitionsPath = path.join(rootDir, 'server', 'services', 'jobDefinitions.js');
  const registryPath = path.join(rootDir, 'server', 'services', 'datasetPartitionRegistry.js');
  if (!fs.existsSync(definitionsPath) || !fs.existsSync(registryPath)) return [];
  try {
    const definitions = require(definitionsPath);
    const registry = require(registryPath);
    const audit = definitions.validateJobDefinitionSources({
      datasetRegistry: registry.DATASET_PARTITION_REGISTRY,
      strict: false,
    });
    return audit.ok ? [] : audit.errors.map(error => `任务契约审计失败：${error}`);
  } catch (error) {
    return [`任务契约审计无法执行：${error.message}`];
  }
}

function runCheck({ rootDir = path.resolve(__dirname, '..'), changedFiles = [] } = {}) {
  const errors = [];
  const map = loadMap(rootDir, errors);
  if (!map) return { ok: false, errors, matchedRoutes: [] };

  for (const requiredFile of map.requiredFiles) {
    if (!fs.existsSync(path.join(rootDir, requiredFile))) {
      errors.push(`缺少必需知识入口：${requiredFile}`);
    }
  }

  errors.push(...collectVersionErrors(rootDir));
  errors.push(...collectGeneratedMatrixErrors(rootDir));
  errors.push(...collectTaskGovernanceImplementationErrors(rootDir));
  errors.push(...collectJobContractErrors(rootDir));
  errors.push(...collectSkillEntryErrors(rootDir));
  errors.push(...collectCunzaiMarkdownVendorErrors(rootDir));
  errors.push(...collectReadSectionErrors(rootDir, map));
  errors.push(...collectEntryDocumentErrors(rootDir));
  const files = [...new Set(changedFiles.map(normalize).filter(Boolean))];
  const { checkDocuments } = require('./knowledge-documents');
  const { evaluate, reviewChanges } = require('./knowledge');
  const report = checkDocuments(rootDir, files);
  errors.push(...report.errors);
  const warnings = report.warnings;
  const candidates = path.join(rootDir, 'governance/knowledge-cases.json');
  if (fs.existsSync(candidates)) {
    try {
      errors.push(...evaluate(map, JSON.parse(fs.readFileSync(candidates, 'utf8'))));
    } catch (e) { errors.push('检索样本无效 ' + e.message); }
  }
  for (const item of reviewChanges(map, files)) {
    warnings.push('请复核 ' + item.file + (item.changed ? '（已改，核对语义）' : '（未改，说明理由）'));
  }
  // schemaVersion 1 的完整生产路由才声明文件依赖，旧版最小夹具仍可验证路径行为。
  if (map.schemaVersion) {
    const targets = new Set(map.routes.flatMap(r => [...(r.read || []), ...(r.update || [])]));
    for (const item of map.reviewOnChange || []) targets.add(item.file);
    for (const file of targets) {
      if (!fs.existsSync(path.join(rootDir, file))) errors.push('路由文件缺失 ' + file);
    }
  }
  const releaseMetadataOnly = isReleaseMetadataOnly(rootDir, files);
  const matchedRoutes = [];
  for (const route of map.routes) {
    if (!route.id || !Array.isArray(route.paths) || !Array.isArray(route.update)) {
      errors.push(`路由定义不完整：${route.id || '(缺少 id)'}`);
      continue;
    }
    const matchedFiles = files.filter(file => route.paths.some(pattern => globMatches(pattern, file)));
    if (matchedFiles.length === 0) continue;
    if (releaseMetadataOnly && (route.id === 'deployment' || route.id === 'frontend')) continue;
    matchedRoutes.push({ id: route.id, files: matchedFiles, risk: route.risk || 'unknown' });
    for (const updateFile of route.update) {
      if (!files.includes(normalize(updateFile))) {
        errors.push(`路由「${route.id}」命中 ${matchedFiles.join('、')}，请同步核对并更新：${updateFile}`);
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings, matchedRoutes };
}

function parseArgs(argv) {
  const options = { rootDir: path.resolve(__dirname, '..'), changedFiles: [], base: null, staged: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--files') options.changedFiles = (argv[++index] || '').split(',').filter(Boolean);
    else if (value === '--base') options.base = argv[++index] || null;
    else if (value === '--staged') options.staged = true;
    else if (value === '--root') options.rootDir = path.resolve(argv[++index] || options.rootDir);
    else throw new Error(`未知参数：${value}`);
  }
  return options;
}

function splitGitOutput(output) {
  return output.split('\0').filter(Boolean);
}

function filesSinceBase(rootDir, base) {
  const result = childProcess.spawnSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`], {
    cwd: rootDir,
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error(`无法读取 Git 变更：${(result.stderr || '').trim()}`);
  }
  return splitGitOutput(result.stdout);
}

function stagedFiles(rootDir) {
  const result = childProcess.spawnSync('git', ['diff', '--cached', '--name-only', '-z'], {
    cwd: rootDir,
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error(`无法读取暂存变更：${(result.stderr || '').trim()}`);
  }
  return splitGitOutput(result.stdout);
}

function commandFiles(rootDir, args) {
  const result = childProcess.spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`无法读取 Git 变更：${(result.stderr || '').trim()}`);
  }
  return splitGitOutput(result.stdout);
}

function workingTreeFiles(rootDir) {
  return [...new Set([
    ...commandFiles(rootDir, ['diff', '--name-only', '-z']),
    ...commandFiles(rootDir, ['diff', '--cached', '--name-only', '-z']),
    ...commandFiles(rootDir, ['ls-files', '--others', '--exclude-standard', '-z'])
  ])].sort();
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    if (options.base && options.staged) throw new Error('--base 与 --staged 不能同时使用');
    if (options.base) options.changedFiles = filesSinceBase(options.rootDir, options.base);
    else if (options.staged) options.changedFiles = stagedFiles(options.rootDir);
    else if (options.changedFiles.length === 0) options.changedFiles = workingTreeFiles(options.rootDir);
  } catch (error) {
    console.error(`知识治理检查失败：${error.message}`);
    process.exit(2);
  }

  const result = runCheck(options);
  for (const route of result.matchedRoutes) {
    console.log(`命中路由：${route.id}（${route.risk}）→ ${route.files.join('、')}`);
  }
  for (const warning of result.warnings || []) console.warn('知识复核：' + warning);
  if (!result.ok) {
    for (const error of result.errors) console.error(`知识治理检查失败：${error}`);
    process.exit(1);
  }
  console.log(`知识治理检查通过：必需入口完整，命中 ${result.matchedRoutes.length} 条路由。`);
}


function collectSkillEntryErrors(rootDir) {
  const errors = [];
  const skillRoot = path.join(rootDir, SKILL_ROOT);
  if (!fs.existsSync(skillRoot)) return errors;
  const entries = fs.readdirSync(skillRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  for (const name of entries) {
    const relative = `${SKILL_ROOT}/${name}/SKILL.md`;
    const filePath = path.join(skillRoot, name, 'SKILL.md');
    if (!fs.existsSync(filePath)) {
      errors.push(`Skill 目录缺少 SKILL.md：${relative}`);
      continue;
    }
    const text = fs.readFileSync(filePath, 'utf8');
    const frontmatter = parseFrontmatter(text);
    if (!frontmatter) {
      errors.push(`Skill 缺少 frontmatter：${relative}`);
      continue;
    }
    if (!frontmatter.name) errors.push(`Skill 缺少 name：${relative}`);
    else if (frontmatter.name !== name) {
      errors.push(`Skill 的 name 必须与目录同名：${relative} → ${frontmatter.name}`);
    }
    if (!frontmatter.description || frontmatter.description.length < MIN_SKILL_DESCRIPTION) {
      errors.push(`Skill 必须有可匹配的 description（至少 ${MIN_SKILL_DESCRIPTION} 字）：${relative}`);
    }
    for (const reference of collectSkillReferences(text)) {
      if (!fs.existsSync(path.join(rootDir, reference))) {
        errors.push(`Skill 引用了不存在的仓库文档：${relative} → ${reference}`);
      }
    }
  }
  return errors;
}

function collectCunzaiMarkdownVendorErrors(rootDir) {
  const errors = [];
  const vendorDir = path.join(rootDir, 'public', 'vendor', 'cunzaimarkdown');
  const manifestPath = path.join(vendorDir, 'manifest.json');
  if (!fs.existsSync(vendorDir)) return errors;
  if (!fs.existsSync(manifestPath)) {
    errors.push('public/vendor/cunzaimarkdown 缺少 manifest.json，请通过上游 npm.cmd run sync:site 同步');
    return errors;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    errors.push(`无法解析 public/vendor/cunzaimarkdown/manifest.json：${err.message}`);
    return errors;
  }
  if (!manifest || manifest.package !== 'cunzaimarkdown' || !manifest.files || typeof manifest.files !== 'object') {
    errors.push('public/vendor/cunzaimarkdown/manifest.json 结构无效，请通过上游 sync:site 重新生成');
    return errors;
  }
  for (const [fileName, meta] of Object.entries(manifest.files)) {
    const abs = path.join(vendorDir, fileName);
    if (!fs.existsSync(abs)) {
      errors.push(`缺失编辑器同步产物：public/vendor/cunzaimarkdown/${fileName}`);
      continue;
    }
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (actualSha !== meta.sha256) {
      errors.push(
        `检测到手改或损坏的编辑器生成物：public/vendor/cunzaimarkdown/${fileName}（SHA256 与 manifest.json 不符，禁止手改，请回 D:\\Users\\cunzaimarkdown 修改并重新 sync:site）`
      );
    }
  }
  return errors;
}

module.exports = {
  collectCunzaiMarkdownVendorErrors,
  collectReadSectionErrors,
  collectSkillEntryErrors,
  collectVersionErrors,
  collectGeneratedMatrixErrors,
  extractHeadings,
  globMatches,
  isReleaseMetadataOnly,
  normalizeHeadingReference,
  normalizeHeadingText,
  parseArgs,
  runCheck,
  splitGitOutput,
  workingTreeFiles,
};

if (require.main === module) main();
