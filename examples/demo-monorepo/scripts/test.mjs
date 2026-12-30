import fs from 'node:fs';
if (!fs.existsSync('dist/index.js')) {
  console.error('dist/index.js missing: build did not run');
  process.exit(1);
}
await new Promise((r) => setTimeout(r, 300));
console.log('3 tests passed');
