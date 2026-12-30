import fs from 'node:fs';
const bad = fs.readdirSync('src').filter((f) => fs.readFileSync(`src/${f}`, 'utf8').includes('debugger'));
if (bad.length) {
  console.error(`debugger statement in ${bad.join(', ')}`);
  process.exit(1);
}
console.log('lint clean');
