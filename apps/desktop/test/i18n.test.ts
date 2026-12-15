import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator, normalizeLocale, translate } from '../src/i18n.ts';

test('i18n：默认 zh-CN，en-US 翻译与参数占位符替换', () => {
  assert.equal(normalizeLocale('en-US'), 'en-US');
  assert.equal(normalizeLocale('fr-FR'), 'zh-CN');
  assert.equal(normalizeLocale(undefined), 'zh-CN');
  assert.match(translate('zh-CN', 'review.banner', { count: 2 }), /2 个文件/);
  assert.match(translate('en-US', 'review.banner', { count: 3 }), /3 file/);
  assert.equal(createTranslator('en-US')('provider.retry'), 'Retry');
  assert.equal(translate('zh-CN', 'state.review'), '待审阅');
  assert.equal(translate('en-US', 'missing.key'), 'missing.key');
});
