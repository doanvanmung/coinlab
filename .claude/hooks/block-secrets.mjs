#!/usr/bin/env node
// Every byte of this app reaches the browser, so an embedded credential is a
// published credential. Patterns are assignment-shaped so prose that merely
// mentions "api key" or "secret" does not trip the guard.
const input = await new Promise((resolve) => {
  let s = '';
  process.stdin.on('data', (d) => (s += d));
  process.stdin.on('end', () => resolve(s));
});

let tool;
try {
  tool = JSON.parse(input).tool_input || {};
} catch {
  process.exit(0);
}

const filePath = tool.file_path || '';
if (!/\.(html|js|mjs|cjs)$/i.test(filePath)) process.exit(0);

const text = [tool.new_string, tool.content]
  .filter((v) => typeof v === 'string')
  .join('\n');
if (!text) process.exit(0);

const PATTERNS = [
  /\b(api[_-]?key|apikey|secret|access[_-]?token|passphrase)\s*[:=]\s*['"][^'"]{8,}['"]/i,
  /x-mbx-apikey/i,
  /authorization\s*[:=]\s*['"]?\s*bearer\s+\S{12,}/i,
  /\b(sk|pk)_(live|test)_[A-Za-z0-9]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

const hit = PATTERNS.find((re) => re.test(text));
if (hit) {
  console.error(
    `Blocked: this edit looks like it embeds a credential (matched ${hit}).\n` +
      'coin-signal-lab.html is served to the browser in full — anything in it is public.\n' +
      'Use a keyless public endpoint, or move the authenticated call behind a proxy you control.'
  );
  process.exit(2);
}
