#!/usr/bin/env node
'use strict';
const { execFileSync } = require('node:child_process');
function git(args) { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
let staged;
try { staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']).split(/\r?\n/).filter(Boolean); }
catch (error) { console.error('AI pre-commit guard: cannot inspect staged files:', error.message); process.exit(2); }
if (!staged.length) { console.log('AI pre-commit guard: no staged changes.'); process.exit(0); }
const secretFiles = staged.filter(file => /(^|\/)(\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx))$/i.test(file) || /(^|\/)(id_rsa|id_ed25519|credentials\.json|secrets?\.json)$/i.test(file));
if (secretFiles.length) {
  console.error('BLOCKED: likely secret or credential files are staged:');
  secretFiles.forEach(file => console.error('  - ' + file));
  process.exit(1);
}
const highRisk = staged.filter(file =>
  /(^|\/)(migrations?|database|printing|plugins?|android|\.github\/workflows)(\/|$)/i.test(file) ||
  /(^|\/)(auth|authorization|payment|mpesa|tenant|permission|sale|inventory)([^/]*\.(?:js|jsx|ts|tsx|py|sql))$/i.test(file)
);
if (highRisk.length && process.env.ZANA_APPROVED_HIGH_RISK_CHANGE !== '1') {
  console.error('BLOCKED: high-risk files are staged. Confirm explicit user authorization before committing.');
  highRisk.forEach(file => console.error('  - ' + file));
  console.error('After approval, rerun with ZANA_APPROVED_HIGH_RISK_CHANGE=1.');
  process.exit(1);
}
try { git(['diff', '--cached', '--check']); }
catch (error) { console.error('BLOCKED: staged diff check failed:', error.message); process.exit(1); }
console.log('AI pre-commit guard: staged-file checks passed.');
