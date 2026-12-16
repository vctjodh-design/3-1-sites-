// Fails when two classic scripts under public/ declare the same top-level name.
//
// The browser loads public/*.js as classic scripts, so every top-level function,
// const, let, var and class shares one global scope. A later file silently
// replaces an earlier one, and the earlier file's own calls then run the wrong
// function — which is how the match-detail panel once stayed blank.
//
// Usage: node scripts/check-globals.mjs
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.cwd(), 'public');
const files = fs
  .readdirSync(dir)
  .filter((name) => name.endsWith('.js'))
  .sort();

const patterns = [
  /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/,
  /^class\s+([A-Za-z_$][\w$]*)/,
];

const declared = new Map();

for (const file of files) {
  const source = fs.readFileSync(path.join(dir, file), 'utf8');
  source.split('\n').forEach((line, index) => {
    // Top-level declarations start at column 0; anything indented is scoped.
    if (!line || line[0] === ' ' || line[0] === '\t' || line[0] === '{' || line[0] === '}') return;
    for (const pattern of patterns) {
      const match = line.match(pattern);
      if (!match) continue;
      const name = match[1];
      const entries = declared.get(name) || [];
      entries.push({ file, line: index + 1 });
      declared.set(name, entries);
      return;
    }
  });
}

const collisions = [...declared.entries()]
  .filter(([, entries]) => new Set(entries.map((entry) => entry.file)).size > 1)
  .sort(([a], [b]) => a.localeCompare(b));

if (collisions.length) {
  console.error(`Duplicate top-level globals across public/*.js (${collisions.length}):`);
  for (const [name, entries] of collisions) {
    const where = entries.map((entry) => `${entry.file}:${entry.line}`).join(', ');
    console.error(`  ${name} — ${where}`);
  }
  console.error('\nRename one side: classic scripts share a single global scope.');
  process.exit(1);
}

console.log(
  `No duplicate top-level globals across ${files.length} classic scripts (${declared.size} names).`,
);
