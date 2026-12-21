import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 1.5.23 出过的事：Premiere 里空文字框的 value 是 null，直接 .trim() 会让整个面板的按钮失灵
test('面板读文字框都走 textOf，不直接用 value', () => {
  const src = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../app.html', import.meta.url), 'utf8');
  const ids = [...html.matchAll(/<(?:textarea|input)\b[^>]*\bid="([\w-]+)"/g)].map((m) => m[1]);
  assert.ok(ids.includes('brief') && ids.includes('synopsis'));
  const bad = ids.filter((id) => new RegExp(`byId\\('${id}'\\)\\.value(?! = )`).test(src));
  assert.deepEqual(bad, []);
  assert.doesNotMatch(src, /\.value\.(trim|split|replace)\(/);
});
test('按钮的刷新放在 try 里，界面出错也不会一直卡在处理中', () => {
  const src = readFileSync(new URL('../panel.js', import.meta.url), 'utf8');
  assert.match(src, /try \{ refresh\(\); await callback\(\); \}/);
});
