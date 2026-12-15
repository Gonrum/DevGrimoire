#!/usr/bin/env node
/** Error frames inside an LLM stream, browser side (T-562); compiles the import-free lib file with tsc. */
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-stream-error-'));
try {
  execFileSync('npx', ['tsc', 'src/lib/stream-error.ts', '--outDir', outDir, '--module', 'commonjs', '--target', 'ES2020', '--skipLibCheck'],
    { cwd: root, stdio: 'pipe' });
} catch (err) {
  console.error('tsc compilation failed:');
  console.error(err.stdout ? err.stdout.toString() : err.message);
  process.exit(1);
}
const { readStreamErrorMessage } = require(path.join(outDir, 'stream-error.js'));

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`✓ ${label}`); } catch (err) {
    failures += 1;
    console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`);
  }
}

check('error frames are recognised with the provider message', () => {
  for (const [frame, re] of [
    [{ error: { message: 'Model unloaded', type: 'server_error' } }, /^LLM stream error \(server_error\): Model unloaded$/],
    [{ error: 'Model unloaded' }, /: Model unloaded$/],
    [{ error: { message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' } }, /\(invalid_request_error, context_length_exceeded\): too long/],
    [{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, /\(overloaded_error\): Overloaded/],
    [{ object: 'error', message: 'bad input', type: 'BadRequestError', code: 400 }, /\(BadRequestError\): bad input/],
    [{ error: {} }, /unknown error/],
  ]) {
    assert.match(readStreamErrorMessage(frame) ?? '', re, JSON.stringify(frame));
  }
});

check('regular chunks are no errors', () => {
  for (const frame of [
    undefined, null, 'x', [], {}, { choices: [{ delta: { content: 'error' } }] }, { error: null }, { error: '' },
    { error: false }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'error' } },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"error":"x"}' } }] } }] },
  ]) {
    assert.equal(readStreamErrorMessage(frame), undefined, JSON.stringify(frame));
  }
});

fs.rmSync(outDir, { recursive: true, force: true });
if (failures) { console.error(`${failures} failing`); process.exit(1); }
console.log('all stream-error checks passed');
