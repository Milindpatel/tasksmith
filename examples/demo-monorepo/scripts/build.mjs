// Stand-in for a real compiler: concatenates src/ into dist/ after a short "compile" delay.
import fs from 'node:fs';
import path from 'node:path';
const { name } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const delay = Number(process.env.DEMO_BUILD_MS ?? 800);
await new Promise((r) => setTimeout(r, delay));
fs.mkdirSync('dist', { recursive: true });
const files = fs.readdirSync('src').sort();
const out = files.map((f) => `// ${f}\n${fs.readFileSync(path.join('src', f), 'utf8')}`).join('\n');
fs.writeFileSync('dist/index.js', `// built ${name} (${process.env.NODE_ENV ?? 'development'})\n${out}`);
console.log(`compiled ${files.length} file(s) for ${name} in ${delay}ms`);
