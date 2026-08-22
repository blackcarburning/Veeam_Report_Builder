'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const appJs = fs.readFileSync(path.join(repoRoot, 'app.js'), 'utf8');
const start = appJs.indexOf('function safeName');
const end = appJs.indexOf('function buildCmd');
if (start < 0 || end <= start) {
  throw new Error('Unable to extract ZIP helper functions from app.js');
}
const zipHelpersSource = appJs.slice(start, end);

const context = {
  TextEncoder,
  TextDecoder,
  Uint8Array,
  Uint32Array,
  DataView,
  Date,
  Blob,
  navigator: {},
  document: {
    createElement() { return {}; },
    body: { appendChild() {} }
  },
  URL: {
    createObjectURL() { return 'blob:test'; },
    revokeObjectURL() {}
  },
  setTimeout() {}
};
vm.createContext(context);
vm.runInContext(zipHelpersSource, context);

const { safeName, makeStoredZip, assertCollectorZip } = context;

function hasUnzip() {
  try {
    cp.execSync('unzip -v', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('safeName sanitizes customer names safely', () => {
  assert.equal(safeName('  Crème brûlée / East*Region  '), 'Creme_brulee_East_Region');
  assert.equal(safeName('...'), 'Customer');
  assert.equal(safeName(''), 'Customer');
});

test('collector ZIP is valid and contains required files', { skip: !hasUnzip() }, () => {
  const files = [
    { name: 'Run-VeeamCollector.cmd', data: 'echo ok' },
    { name: 'Collect-VeeamInventory.ps1', data: 'Write-Host ok' },
    { name: 'collector-config.json', data: '{"Customer":"Demo"}' },
    { name: 'README.txt', data: 'Read me' }
  ];

  const zip = makeStoredZip(files);
  assert.ok(zip.length > 100, 'ZIP should be non-empty');
  assert.doesNotThrow(() => assertCollectorZip(zip));

  const tempZip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'veeam-zip-test-')), 'collector.zip');
  fs.writeFileSync(tempZip, Buffer.from(zip));

  const testOutput = cp.execSync(`unzip -t ${JSON.stringify(tempZip)}`, { encoding: 'utf8' });
  assert.match(testOutput, /No errors detected in compressed data/);

  const listOutput = cp.execSync(`unzip -Z1 ${JSON.stringify(tempZip)}`, { encoding: 'utf8' });
  const names = listOutput.trim().split(/\r?\n/).filter(Boolean);
  assert.deepEqual(names, files.map(f => f.name));
});
