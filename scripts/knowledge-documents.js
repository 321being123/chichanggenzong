'use strict';

const fs = require('node:fs');
const path = require('node:path');

function prose(text) {
  let fence = '';
  return text.split(/\r?\n/).map(line => {
    if (fence) {
      if (new RegExp('^ {0,3}' + fence[0] + '{' + fence.length + ',}\\s*$').test(line)) fence = '';
      return '';
    }
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (opening) { fence = opening[1]; return ''; }
    return line;
  });
}

function anchors(lines) {
  const ids = new Set();
  for (const line of lines) {
    for (const match of line.matchAll(/<a\s+(?:id|name)=["']([^"']+)["']/gi)) ids.add(match[1]);
    const heading = line.match(/^ {0,3}#{1,6}\s+(.+)/);
    if (!heading) continue;
    const slug = heading[1].trim().toLowerCase().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replace(/ /g, '-');
    let id = slug;
    for (let i = 1; ids.has(id); i++) id = slug + '-' + i;
    ids.add(id);
  }
  return ids;
}

function taskInfo(file, lines, errors, warnings) {
  // 只解析首个二级标题前的当前字段，历史和示例中的同名字段无效。
  const stop = lines.findIndex(line => /^##\s/.test(line));
  const header = lines.slice(0, stop < 0 ? lines.length : stop);
  function field(name) {
    const values = header.map(l => l.replace(/^[-* \t]+/, '').replace(/[*`]/g, ''))
      .map(l => l.match(new RegExp('^' + name + '\\s*[：:]\\s*(.+)'))?.[1]?.trim()).filter(Boolean);
    if (new Set(values).size > 1) errors.push(file + ' 当前' + name + '冲突');
    return values[0] || '';
  }
  const status = field('状态');
  const phase = field('交接阶段');
  if (status === '已关闭' && ['开发中', '待整合', '已整合待发布', '已部署待验收'].includes(phase)) {
    errors.push(file + ' 已关闭但交接阶段仍为' + phase);
  }
  if (status === '已关闭' && phase === '已验收') warnings.push(file + ' 可核实遗留后归档');
  if (phase === '待核验') warnings.push(file + ' 历史整合与发布映射待核验，不能据此重发');
  if (!status || !phase) warnings.push(file + ' 缺少状态或交接阶段，需核对原卡');
  const deployed = [status, phase].join(' ').match(/(\d+\.\d+\.\d+\.\d+).*?(?:已上线|已部署|完成生产部署|生产上线)/);
  const next = lines.findIndex(l => /^##\s[^#]*下一步/.test(l));
  if (deployed && next >= 0) {
    for (const l of lines.slice(next + 1)) {
      if (/^##\s/.test(l)) break;
      if (l.includes(deployed[1]) && /待发布|待部署|完成定版|执行.{0,6}生产部署/.test(l)) {
        warnings.push(file + ' 版本 ' + deployed[1] + ' 已有部署描述，下一步疑似仍要求发布');
        break;
      }
    }
  }
  return { file, status, phase };
}

function checkDocuments(root, files) {
  const errors = [], warnings = [], tasks = [], cache = new Map();
  const get = f => prose(fs.readFileSync(path.join(root, f), 'utf8'));
  for (const file of new Set(files)) {
    if (!/\.md$/i.test(file) || !fs.existsSync(path.join(root, file))) continue;
    const lines = get(file);
    if (/^docs\/tasks\/active\//.test(file)) tasks.push(taskInfo(file, lines, errors, warnings));
    const month = file.match(/^docs\/releases\/(\d{4}-\d\d)\.md$/)?.[1];
    const cutoff = file.match(/^docs\/生产部署历史记录_截至(\d{8})\.md$/)?.[1];
    const seen = new Set();
    lines.forEach((line, i) => {
      const at = file + ':' + (i + 1);
      if (month || cutoff) {
        const isReceipt = /^#{2,6} .*回执/.test(line);
        const date = (isReceipt || (cutoff && /^>?(?:\s|\*)*发布回执/.test(line))) && line.match(/\d{4}-\d\d-\d\d/)?.[0];
        if (month && isReceipt && !date) errors.push(at + ' 回执缺少上海日期');
        if (month && isReceipt) {
          const version = line.match(/\d+\.\d+\.\d+\.\d+/)?.[0];
          if (version) {
            const key = 'release-' + version.replaceAll('.', '');
            const previous = [];
            for (let p = i - 1; p >= 0 && (!lines[p].trim() || lines[p].startsWith('<a id=')); p--) previous.push(lines[p]);
            if (!previous.some(l => l.startsWith('<a id="' + key + '"') || l.startsWith('<a id="' + key + '-'))) {
              errors.push(at + ' 缺版本锚点 ' + key);
            }
          }
        }
        if (month && date && !date.startsWith(month)) errors.push(at + ' 回执月份不符 ' + date);
        if (cutoff && date && date.replaceAll('-', '') > cutoff &&
            !/^\[原文与证据\]\(releases\//.test(lines[i + 2] || '')) errors.push(at + ' 回执超出封存日期');
        const id = line.match(/^<a id="(release-[^"]+)"/)?.[1];
        if (id && seen.has(id)) errors.push(at + ' 重复回执锚点 ' + id);
        if (id) seen.add(id);
      }
      // 只解析仓库内 Markdown 行内链接。跳过外部地址、代码和二进制附件。
      const text = line.replace(/`+[^`]*`+/g, '');
      for (const [, raw] of text.matchAll(/\]\(\s*<?([^)>]*?)(?:>)?\)/g)) {
        if (/^(?:[a-z]+:|\/)/i.test(raw) || !/^(?:[^#]+\.md(?:#.*)?|#.+)$/i.test(raw)) continue;
        let dest, id;
        try { [dest, id] = raw.split('#').map(decodeURIComponent); }
        catch { errors.push(at + ' 链接编码非法 ' + raw); continue; }
        const target = dest ? path.posix.normalize(path.posix.join(path.posix.dirname(file), dest)) : file;
        if (target.startsWith('../') || target.includes('\\') || !fs.existsSync(path.join(root, target))) {
          errors.push(at + ' 目标缺失 ' + raw);
        } else if (id) {
          if (!cache.has(target)) cache.set(target, anchors(get(target)));
          if (!cache.get(target).has(id)) errors.push(at + ' 锚点缺失 ' + raw);
        }
      }
    });
  }
  return { errors, warnings, tasks };
}

module.exports = { checkDocuments, prose, anchors };
