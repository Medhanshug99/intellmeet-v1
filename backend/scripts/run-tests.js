const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testDir = path.resolve(__dirname, '../test');
const files = fs
  .readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

if (files.length === 0) {
  console.error('No *.test.js files found in', testDir);
  process.exit(1);
}

console.log(`Running ${files.length} test files:\n  - ${files.join('\n  - ')}`);

const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: path.resolve(__dirname, '..'),
  stdio: 'inherit',
});

if (result.error) {
  console.error('Failed to spawn node --test:', result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
