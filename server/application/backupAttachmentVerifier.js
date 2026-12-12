// 隔离恢复附件一致性对账工具（Item 05）
// 逐文件核对存在性、字节数与 SHA-256；区分 missing / size_mismatch / hash_mismatch / orphan / withdrawn_excluded；
// 严禁自动删除任何异常或孤立文件，只登记报告（且报告不含附件正文或密钥）。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const repo = require('../repositories/backupAttachmentRepository');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function listFilesRecursive(rootDir, prefix = '') {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      out.push({ rel, abs });
    }
  }
  return out;
}

function reconcileCategory({ category, rows, uploadDir }) {
  const seenKeys = new Set();
  const report = {
    category,
    totalRecords: rows.length,
    activeRecords: 0,
    withdrawnExcluded: 0,
    ok: 0,
    missing: [],
    sizeMismatch: [],
    hashMismatch: [],
    orphans: [],
  };

  for (const row of rows) {
    const key = String(row.storage_key || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (key) seenKeys.add(key);

    if (row.is_active !== true) {
      report.withdrawnExcluded += 1;
      continue;
    }
    report.activeRecords += 1;

    const absPath = path.resolve(uploadDir, key);
    const resolvedRoot = path.resolve(uploadDir);
    if (!absPath.startsWith(resolvedRoot) || !fs.existsSync(absPath)) {
      report.missing.push({ id: row.id, storageKey: key });
      continue;
    }
    const stat = fs.statSync(absPath);
    const actualSize = Number(stat.size);
    const expectedSize = row.expected_size != null ? Number(row.expected_size) : null;
    if (expectedSize !== null && Number.isFinite(expectedSize) && actualSize !== expectedSize) {
      report.sizeMismatch.push({ id: row.id, storageKey: key, expectedSize, actualSize });
      continue;
    }
    const expectedSha = String(row.expected_sha256 || '').trim().toLowerCase();
    if (expectedSha) {
      const actualSha = sha256File(absPath).toLowerCase();
      if (actualSha !== expectedSha) {
        report.hashMismatch.push({ id: row.id, storageKey: key, expectedSha, actualSha });
        continue;
      }
    }
    report.ok += 1;
  }

  for (const file of listFilesRecursive(uploadDir)) {
    if (!seenKeys.has(file.rel)) {
      report.orphans.push({ storageKey: file.rel });
    }
  }

  report.passed = report.missing.length === 0 && report.sizeMismatch.length === 0 && report.hashMismatch.length === 0;
  return report;
}

async function verifyRecoveredAttachments({ dirs, tx = null } = {}) {
  const [fbRows, knRows, csRows] = await Promise.all([
    repo.listFeedbackAttachments(tx),
    repo.listKnowledgeAttachments(tx),
    repo.listCourseAttachments(tx),
  ]);
  const categories = {
    feedback: reconcileCategory({ category: 'feedback', rows: fbRows, uploadDir: dirs.feedback }),
    knowledge: reconcileCategory({ category: 'knowledge', rows: knRows, uploadDir: dirs.knowledge }),
    course: reconcileCategory({ category: 'course', rows: csRows, uploadDir: dirs.course }),
  };
  const passed = Object.values(categories).every(c => c.passed);
  return {
    verifiedAt: new Date().toISOString(),
    passed,
    categories,
  };
}

module.exports = {
  reconcileCategory,
  verifyRecoveredAttachments,
};
