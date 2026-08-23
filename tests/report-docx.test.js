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

function hasUnzip() {
  try {
    cp.execSync('unzip -v', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function createElement() {
  return {
    value: '',
    checked: true,
    files: null,
    disabled: false,
    className: '',
    innerHTML: '',
    textContent: '',
    style: {},
    addEventListener() {},
    setAttribute() {},
    click() {},
    remove() {}
  };
}

function loadApp() {
  const ids = [
    'versionBadge', 'customerName', 'serverName', 'jobFilter', 'auditDays', 'maxSessions',
    'maxRestorePoints', 'downloadPackage', 'downloadDocx', 'fileInput', 'jsonInput', 'loadSample',
    'clearData', 'packageStatus', 'importStatus', 'summaryCards', 'findings', 'sectionPreview',
    'collectInfrastructure', 'collectJobs', 'collectRepositories', 'collectRestorePoints',
    'collectSessions', 'collectSecurity', 'collectTapeCloud', 'collectCommandInventory'
  ];
  const elements = Object.fromEntries(ids.map(id => [id, createElement()]));
  elements.customerName.value = 'Customer';
  elements.serverName.value = 'localhost';
  elements.jobFilter.value = '*';
  elements.auditDays.value = '90';
  elements.maxSessions.value = '300';
  elements.maxRestorePoints.value = '1000';

  const context = {
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint32Array,
    DataView,
    Date,
    Blob,
    navigator: {},
    URL: {
      createObjectURL() { return 'blob:test'; },
      revokeObjectURL() {}
    },
    setTimeout(fn) {
      if (typeof fn === 'function') fn();
      return 1;
    },
    document: {
      getElementById(id) {
        if (!elements[id]) elements[id] = createElement();
        return elements[id];
      },
      createElement,
      body: { appendChild() {} }
    }
  };

  vm.createContext(context);
  vm.runInContext(appJs, context);
  return { context, elements };
}

function parseZipBytes(context, bytes) {
  const start = bytes.byteOffset || 0;
  const end = start + bytes.byteLength;
  return context.parseStoredZip(bytes.buffer.slice(start, end));
}

test('legacy JSON still renders preview tables and summary cards', () => {
  const { context, elements } = loadApp();
  const legacy = {
    CustomerName: 'Legacy Customer',
    RequestedServer: 'legacy-vbr',
    GeneratedAt: '2026-08-23T07:00:00Z',
    ToolVersion: '1.0.0',
    Sections: {
      Jobs: [
        { Name: 'Legacy Job', Kind: 'VBRJob', Type: 'VMware Backup', IsScheduleEnabled: false, LatestResult: 'Warning', Repository: 'Repo01' }
      ],
      Repositories: [
        { Name: 'Repo01', Tier: 'Standard', Type: 'WinLocal', FreePercent: 15.2, FreeBytes: 5120, TotalBytes: 10240 }
      ],
      Sessions: [
        { Name: 'Legacy Job', Result: 'Warning', EndTime: '2026-08-22T01:00:00Z' }
      ],
      RestorePoints: [
        { Backup: 'Legacy Job', Name: 'VM01', CreationTime: '2026-08-22T01:00:00Z', Type: 'Full' }
      ]
    },
    HealthFindings: [
      { Severity: 'Warning', Area: 'Jobs', Item: 'Legacy Job', Message: 'Latest result is Warning.' }
    ],
    Warnings: []
  };

  assert.doesNotThrow(() => context.importDataObject(legacy));
  assert.equal(elements.downloadDocx.disabled, false);
  assert.match(elements.summaryCards.innerHTML, /Schedules Disabled/);
  assert.match(elements.findings.innerHTML, /Health Findings/);
  assert.match(elements.sectionPreview.innerHTML, /Job Scheduling/);
  assert.match(elements.sectionPreview.innerHTML, /Repositories/);
});

test('DOCX contains required Open XML parts and paginated sections', { skip: !hasUnzip() }, () => {
  const { context } = loadApp();
  const data = {
    CustomerName: 'Docx Customer',
    RequestedServer: 'vbr01',
    GeneratedAt: '2026-08-23T07:00:00Z',
    ToolVersion: '1.2.0',
    Sections: {
      Jobs: [
        { Name: 'Daily Job', Kind: 'VBRJob', Type: 'VMware Backup', IsScheduleEnabled: true, ScheduleType: 'Daily', NextRun: '2026-08-24T01:00:00Z', DailySchedule: 'Time=01:00', LatestResult: 'Success', Repository: 'Repo01' }
      ],
      StandardRepositories: [
        { Name: 'Repo01', Tier: 'Standard', Type: 'WinLocal', Provider: 'Direct', Host: 'repo01', FreePercent: 42.1, FreeBytes: 4096, UsedBytes: 4096, TotalBytes: 8192 }
      ],
      Backups: [
        { Name: 'Daily Job', Type: 'Forward Incremental', Repository: 'Repo01', ObjectCount: 4, IsEncrypted: false, CreationTime: '2026-08-22T02:00:00Z' }
      ]
    },
    HealthFindings: [
      { Severity: 'Warning', Area: 'Repositories', Item: 'Repo01', Message: 'Free space is 42.1%.' }
    ],
    Warnings: [
      { Section: 'CloudTenants', Message: 'Unavailable in this edition.' }
    ]
  };

  const docx = context.buildDocx(data);
  const files = parseZipBytes(context, docx);
  const names = [...files.keys()].sort();
  assert.deepEqual(names, [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/_rels/document.xml.rels',
    'word/document.xml',
    'word/footer1.xml',
    'word/header1.xml',
    'word/styles.xml'
  ]);

  const documentXml = context.bytesToText(files.get('word/document.xml'));
  const footerXml = context.bytesToText(files.get('word/footer1.xml'));
  assert.match(documentXml, /w:headerReference/);
  assert.match(documentXml, /w:footerReference/);
  assert.match(documentXml, /w:br w:type="page"/);
  assert.match(documentXml, /Executive Summary/);
  assert.match(documentXml, /Job Scheduling/);
  assert.match(footerXml, /PAGE/);

  const tempDocx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'veeam-docx-test-')), 'report.docx');
  fs.writeFileSync(tempDocx, Buffer.from(docx));
  const unzipTest = cp.execSync(`unzip -t ${JSON.stringify(tempDocx)}`, { encoding: 'utf8' });
  assert.match(unzipTest, /No errors detected in compressed data/);
});

test('collector source references richer V13 collection paths', () => {
  assert.match(appJs, /Get-VBRUnstructuredBackupJob/);
  assert.match(appJs, /Get-VBRNASBackupJob/);
  assert.match(appJs, /Get-VBRInstanceLicenseSummary/);
  assert.match(appJs, /StandardRepositories/);
  assert.match(appJs, /RepositoryCapacityExtents/);
  assert.match(appJs, /Get-VBRBackupFile/);
});
