import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Overall month-to-date explanation is shown without changing the progress calculation', async () => {
  const html = await readFile(new URL('../tracker.html', import.meta.url), 'utf8');
  const main = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  const styles = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(html, /<p class="overall-caption">Calculated from the 1st of this month through today\. Future days are not included\.<\/p>/);
  assert.match(styles, /\.overall-caption\{[^}]*color:var\(--mut\)[^}]*font-size:8px[^}]*text-align:center/);
  assert.match(main, /overallPercent/);
});

test('password recovery form is wired to the existing sign-in callback route', async () => {
  const html = await readFile(new URL('../tracker.html', import.meta.url), 'utf8');
  const main = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(html, /id="accountPasswordLabel" for="accountPassword"/);
  assert.match(main, /resetting\?'Set new password'/);
  assert.match(main, /new URL\('\/signin\?recovery=1',location\.origin\)/);
  assert.match(main, /shouldOpenAccountDialog\(\{pathname:location\.pathname,search:location\.search,recoveryMode,recoveryError\}\)/);
});
