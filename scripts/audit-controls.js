// Static dead-control audit: every data-* attribute placed on a <button> in a screen's templates must be
// read somewhere in that screen's code (dataset.x, [data-x], hasAttribute('data-x')).
//   node scripts/audit-controls.js
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'js');
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
// Attributes that only carry data for another handler (not actions by themselves).
const PAYLOAD = new Set(['ids', 'v', 'a', 'g', 'to', 'name', 'qty', 'label', 'table', 'i', 'n']);
let problems = 0;
for (const f of readdirSync(dir).filter((x) => x.endsWith('.js') && x !== 'lib.js')) {
  const src = readFileSync(join(dir, f), 'utf8');
  const buttons = src.match(/<button[^>]*>/g) || [];
  const attrs = new Set();
  for (const b of buttons) for (const m of b.matchAll(/data-([a-z-]+)/g)) attrs.add(m[1]);
  const alias = /const d = b\.dataset/.test(src); // handlers that read `d.x` from `const d = b.dataset`
  const unread = [...attrs].filter((a) => !PAYLOAD.has(a) && !src.includes(`dataset.${camel(a)}`) && !src.includes(`[data-${a}`) && !src.includes(`'data-${a}'`)
    && !(alias && new RegExp(`\\bd\\.${camel(a)}\\b`).test(src)));
  const noAttr = buttons.filter((b) => !/data-[a-z]/.test(b) && !/type="submit"/.test(b));
  console.log(`${f}: ${buttons.length} button templates, ${attrs.size} action attributes${unread.length ? ' — NOT HANDLED: ' + unread.join(', ') : ''}${noAttr.length ? ' — WITHOUT ACTION: ' + noAttr.join(' | ') : ''}`);
  problems += unread.length + noAttr.length;
}
console.log(problems ? `${problems} problem(s)` : 'OK: every button template is wired to a handler.');
process.exit(problems ? 1 : 0);
