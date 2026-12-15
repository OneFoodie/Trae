import test from 'node:test';
import assert from 'node:assert/strict';
import { detectAIsolation } from '../src/infrastructure/a-isolation.ts';
import { shellQuote, wrapCommandForIsolation } from '../src/domain/isolation.ts';

test('A 档隔离探测：bubblewrap / sandbox-exec / Windows 诚实回退', () => {
  const linuxWithBwrap = detectAIsolation({
    platform: 'linux',
    hasCommand: (cmd) => cmd === 'bwrap',
  });
  assert.equal(linuxWithBwrap.backend, 'bubblewrap');
  assert.equal(linuxWithBwrap.enabled, true);

  const linuxWithout = detectAIsolation({ platform: 'linux', hasCommand: () => false });
  assert.equal(linuxWithout.backend, 'none');
  assert.equal(linuxWithout.enabled, false);
  assert.match(linuxWithout.reason ?? '', /bwrap/);

  const win = detectAIsolation({ platform: 'win32' });
  assert.equal(win.backend, 'none');
  assert.match(win.reason ?? '', /AppContainer/);

  const mac = detectAIsolation({ platform: 'darwin' });
  if (process.platform !== 'darwin') {
    assert.equal(mac.backend, 'none');
  }
});

test('A 档命令包装：bubblewrap 与 sandbox-exec 参数与 shell 引用', () => {
  const bwrap = wrapCommandForIsolation("node -e \"console.log('hi')\"", '/ws/src', '/ws', {
    backend: 'bubblewrap',
    enabled: true,
  });
  assert.match(bwrap, /^bwrap /);
  assert.match(bwrap, /'--unshare-net'/);
  assert.match(bwrap, /'--ro-bind' '\/' '\/'/);
  assert.match(bwrap, /'--bind' '\/ws' '\/ws'/);
  assert.match(bwrap, /'--chdir' '\/ws\/src'/);
  assert.match(bwrap, /'\/bin\/sh' '-lc'/);

  const seatbelt = wrapCommandForIsolation('echo hi', '/ws', '/ws', {
    backend: 'sandbox-exec',
    enabled: true,
  });
  assert.match(seatbelt, /^sandbox-exec -p /);
  assert.match(seatbelt, /\(deny default\)/);
  assert.match(seatbelt, /\(subpath "\/ws"\)/);

  const raw = wrapCommandForIsolation('echo hi', '/ws', '/ws', { backend: 'none', enabled: false });
  assert.equal(raw, 'echo hi');
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});
