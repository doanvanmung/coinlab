#!/usr/bin/env node
// The whole app is one inline <script> with no build step, so a syntax error
// renders a blank page with nothing but a console message. Exit 2 reports the
// parse error back to Claude so it gets fixed in the same turn.
import fs from 'node:fs';
import vm from 'node:vm';

const input = await new Promise((resolve) => {
  let s = '';
  process.stdin.on('data', (d) => (s += d));
  process.stdin.on('end', () => resolve(s));
});

let filePath = '';
try {
  filePath = (JSON.parse(input).tool_input || {}).file_path || '';
} catch {
  process.exit(0);
}

if (!/coin-signal-lab\.html$/i.test(filePath) || !fs.existsSync(filePath)) process.exit(0);

const html = fs.readFileSync(filePath, 'utf8');
// Bare <script> only — the two CDN <script src=...> tags have no body to parse.
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];

if (blocks.length === 0) {
  console.error('coin-signal-lab.html has no inline <script> block left — the app logic was deleted.');
  process.exit(2);
}

for (const [, code] of blocks) {
  try {
    new vm.Script(code);
  } catch (e) {
    console.error(`Inline script syntax error in ${filePath}: ${e.message}`);
    process.exit(2);
  }
}
