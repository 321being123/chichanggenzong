'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');

const venvPython = path.join(__dirname, '..', '..', 'venv',
  ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
const ipoVenvPython = path.join(__dirname, '..', '..', 'ipo-report', 'venv',
  ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
const operatorRequest = z.object({
  script: z.string().endsWith('.py'),
  args: z.array(z.string()).default([]),
  stdinPayload: z.unknown().optional(),
  timeoutMs: z.int().positive().max(2_147_483_647).default(60_000),
});
const runtimeEnvironment = ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'];

async function runPythonOperator(options) {
  const { script, args, stdinPayload, timeoutMs } = operatorRequest.parse(options);
  const { outputSchema } = options;
  if (!outputSchema || typeof outputSchema.parse !== 'function') throw new TypeError('Python 输出必须提供校验合同');
  const configured = process.env.IPO_PYTHON_PATH || process.env.PYTHON;
  const python = configured || (fs.existsSync(venvPython) ? venvPython : ipoVenvPython);
  if (!path.isAbsolute(python) || !fs.existsSync(python)) throw new Error('缺少任务独立的 Python 解释器');
  const input = JSON.stringify(stdinPayload ?? null) + '\n';
  const env = Object.fromEntries(runtimeEnvironment.flatMap(name => (
    process.env[name] ? [[name, process.env[name]]] : []
  )));
  return new Promise((resolve, reject) => {
    const child = execFile(python, ['-E', '-s', '-X', 'utf8', path.resolve(script), ...args], {
      env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) {
        reject(new Error(error.killed ? 'Python 算子超时或超出输出限制' : 'Python 算子执行失败', { cause: error }));
        return;
      }
      try {
        resolve(outputSchema.parse(JSON.parse(stdout)));
      } catch (parseError) {
        reject(new Error('Python 算子输出不符合 JSON 合同', { cause: parseError }));
      }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(input, 'utf8');
  });
}

module.exports = { runPythonOperator };
