import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'resources', '.git', 'test']);

interface SourceFile {
  rel: string;
  abs: string;
  imports: Array<{ specifier: string; resolved: string | null }>;
}

function isExternal(specifier: string): boolean {
  return !specifier.startsWith('.') && !specifier.startsWith('/');
}

function normalize(p: string): string {
  return p.replace(/\\/g, '/');
}

async function collectSources(rootRel: string, predicate: (rel: string) => boolean): Promise<SourceFile[]> {
  const rootAbs = path.join(repoRoot, rootRel);
  const files: SourceFile[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name));
      } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
        const abs = path.join(dir, entry.name);
        const rel = normalize(path.relative(repoRoot, abs));
        if (!predicate(rel)) continue;
        files.push({ rel, abs, imports: parseImports(await fs.readFile(abs, 'utf8'), rel) });
      }
    }
  }
  await walk(rootAbs);
  return files;
}

function parseImports(source: string, rel: string): Array<{ specifier: string; resolved: string | null }> {
  const result: Array<{ specifier: string; resolved: string | null }> = [];
  const specifierRe = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(specifierRe)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (!specifier) continue;
    let resolved: string | null = null;
    if (specifier.startsWith('.')) {
      const target = path.resolve(path.dirname(path.join(repoRoot, rel)), specifier);
      resolved = normalize(path.relative(repoRoot, target));
    }
    result.push({ specifier, resolved });
  }
  return result;
}

test('架构分层：runtime 领域层纯函数化，不依赖应用/基础设施/Node IO', async () => {
  const files = await collectSources('packages/runtime/src', (rel) => rel.includes('/domain/'));
  assert.ok(files.length > 0);
  for (const file of files) {
    const violations = file.imports.filter((item) => {
      if (item.specifier.startsWith('.')) {
        return !item.resolved?.startsWith('packages/runtime/src/domain/');
      }
      if (item.specifier.startsWith('node:')) return true;
      return item.specifier !== '@loom/protocol';
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `领域层仅允许依赖领域内部与共享内核 @loom/protocol：${file.rel}`,
    );
  }
});

test('架构分层：runtime 应用层只依赖领域层与能力契约，不直接依赖基础设施', async () => {
  const files = await collectSources('packages/runtime/src', (rel) =>
    /\/application\//.test(rel),
  );
  assert.ok(files.length > 0);
  const allowedExternal = new Set([
    '@loom/protocol',
    '@loom/context',
    '@loom/patch',
    '@loom/indexer',
    '@loom/sandbox',
    '@loom/tools',
    '@loom/gateway',
  ]);
  for (const file of files) {
    const violations = file.imports.filter((item) => {
      if (item.specifier.startsWith('.')) {
        return !(
          item.resolved?.startsWith('packages/runtime/src/application/') ||
          item.resolved?.startsWith('packages/runtime/src/domain/')
        );
      }
      if (item.specifier.startsWith('node:')) return true;
      return !allowedExternal.has(item.specifier);
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `应用层不得直接引用基础设施适配器：${file.rel}`,
    );
  }
});

test('架构分层：runtime 基础设施层不反向依赖应用服务与组合根', async () => {
  const files = await collectSources('packages/runtime/src', (rel) =>
    /\/infrastructure\//.test(rel),
  );
  assert.ok(files.length > 0);
  for (const file of files) {
    // 仅检查相对跨层引用；外部 Node/@loom 依赖允许出现在基础设施层。
    const relativeViolations = file.imports.filter(
      (item) =>
        item.specifier.startsWith('.') &&
        !(
          item.resolved?.startsWith('packages/runtime/src/infrastructure/') ||
          item.resolved?.startsWith('packages/runtime/src/domain/')
        ),
    );
    assert.deepEqual(
      relativeViolations.map((item) => `${file.rel}: ${item.specifier} -> ${item.resolved}`),
      [],
      `基础设施层只能实现领域端口并依赖领域层：${file.rel}`,
    );
  }
});

test('架构分层：desktop server 领域层不依赖应用/基础设施/接口层与 Node IO', async () => {
  const files = await collectSources('apps/desktop/server', (rel) =>
    rel.includes('/server/domain/'),
  );
  assert.ok(files.length > 0);
  for (const file of files) {
    const violations = file.imports.filter((item) => {
      if (item.specifier.startsWith('.')) {
        return !(
          item.resolved?.startsWith('apps/desktop/server/domain/') ||
          item.resolved?.startsWith('apps/desktop/shared/')
        );
      }
      if (item.specifier.startsWith('node:')) return true;
      return item.specifier !== '@loom/protocol';
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `领域层必须是可单测的纯规则：${file.rel}`,
    );
  }
});

test('架构分层：desktop server 应用层不依赖基础设施/接口层与 Node IO', async () => {
  const files = await collectSources('apps/desktop/server', (rel) =>
    rel.includes('/server/application/'),
  );
  assert.ok(files.length > 0);
  const allowedExternal = new Set(['@loom/protocol', '@loom/context']);
  for (const file of files) {
    const violations = file.imports.filter((item) => {
      if (item.specifier.startsWith('.')) {
        return !(
          item.resolved?.startsWith('apps/desktop/server/application/') ||
          item.resolved?.startsWith('apps/desktop/server/domain/')
        );
      }
      if (item.specifier.startsWith('node:')) return true;
      return !allowedExternal.has(item.specifier);
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `应用层通过端口访问外部能力：${file.rel}`,
    );
  }
});

test('架构分层：desktop server 基础设施层可依赖领域与端口，不依赖接口层', async () => {
  const files = await collectSources('apps/desktop/server', (rel) =>
    rel.includes('/server/infrastructure/'),
  );
  assert.ok(files.length > 0);
  for (const file of files) {
    const violations = file.imports.filter((item) => {
      if (!item.specifier.startsWith('.')) return false;
      return !(
        item.resolved?.startsWith('apps/desktop/server/infrastructure/') ||
        item.resolved?.startsWith('apps/desktop/server/domain/') ||
        item.resolved === 'apps/desktop/server/application/ports.ts'
      );
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `基础设施层不得依赖接口层或其他应用服务：${file.rel}`,
    );
  }
});

test('架构分层：desktop server 接口层只依赖应用层与领域层，不直连基础设施', async () => {
  const files = await collectSources('apps/desktop/server', (rel) =>
    rel.includes('/server/interfaces/'),
  );
  assert.ok(files.length > 0);
  for (const file of files) {
    const violations = file.imports.filter((item) => {
      if (!item.specifier.startsWith('.')) return false;
      return !(
        item.resolved?.startsWith('apps/desktop/server/interfaces/') ||
        item.resolved?.startsWith('apps/desktop/server/application/') ||
        item.resolved?.startsWith('apps/desktop/server/domain/')
      );
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `接口层通过应用服务访问用例，不直接依赖基础设施适配器：${file.rel}`,
    );
  }
});

test('架构分层：gateway 领域层纯规则化，应用层编排不依赖 Provider 适配器', async () => {
  const domainFiles = await collectSources('packages/gateway/src', (rel) => rel.includes('/domain/'));
  assert.ok(domainFiles.length > 0);
  for (const file of domainFiles) {
    const violations = file.imports.filter((item) => {
      if (item.specifier.startsWith('.')) {
        return !item.resolved?.startsWith('packages/gateway/src/domain/');
      }
      if (item.specifier.startsWith('node:')) return true;
      return item.specifier !== '@loom/protocol';
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `gateway 领域层只允许共享内核与领域内部依赖：${file.rel}`,
    );
  }
  const applicationFiles = await collectSources('packages/gateway/src', (rel) =>
    rel.includes('/application/'),
  );
  assert.ok(applicationFiles.length > 0);
  for (const file of applicationFiles) {
    const violations = file.imports.filter((item) => {
      if (item.specifier.startsWith('.')) {
        return !(
          item.resolved?.startsWith('packages/gateway/src/application/') ||
          item.resolved?.startsWith('packages/gateway/src/domain/')
        );
      }
      if (item.specifier.startsWith('node:')) return true;
      return item.specifier !== '@loom/protocol';
    });
    assert.deepEqual(
      violations.map((item) => `${file.rel}: ${item.specifier}`),
      [],
      `gateway 应用层不得依赖基础设施 Provider：${file.rel}`,
    );
  }
});

async function assertImportsAllowed(
  rootRel: string,
  relPredicate: (rel: string) => boolean,
  isAllowed: (file: SourceFile, item: { specifier: string; resolved: string | null }) => boolean,
  message: string,
): Promise<void> {
  const files = await collectSources(rootRel, relPredicate);
  assert.ok(files.length > 0, `未找到待检查源码：${rootRel}`);
  const violations: string[] = [];
  for (const file of files) {
    for (const item of file.imports) {
      if (!isAllowed(file, item)) {
        violations.push(`${file.rel}: ${item.specifier}${item.resolved ? ` -> ${item.resolved}` : ''}`);
      }
    }
  }
  assert.deepEqual(violations, [], message);
}

test('架构分层：patch 包领域纯算法 / 应用引擎 / 基础设施适配', async () => {
  await assertImportsAllowed(
    'packages/patch/src',
    (rel) => rel.includes('/domain/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) return Boolean(item.resolved?.startsWith('packages/patch/src/domain/'));
      if (item.specifier.startsWith('node:')) return false;
      return item.specifier === '@loom/protocol' || item.specifier === 'diff';
    },
    'patch 领域层不依赖基础设施与 IO',
  );
  await assertImportsAllowed(
    'packages/patch/src',
    (rel) => rel.includes('/application/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) {
        return Boolean(
          item.resolved?.startsWith('packages/patch/src/application/') ||
            item.resolved?.startsWith('packages/patch/src/domain/'),
        );
      }
      if (item.specifier.startsWith('node:')) return item.specifier === 'node:path';
      return item.specifier === '@loom/protocol' || item.specifier === '@loom/sandbox';
    },
    'patch 应用层不直接依赖影子仓与语法校验适配器',
  );
  await assertImportsAllowed(
    'packages/patch/src',
    (rel) => rel.includes('/infrastructure/'),
    (_file, item) =>
      !item.specifier.startsWith('.') ||
      Boolean(
        item.resolved?.startsWith('packages/patch/src/infrastructure/') ||
          item.resolved?.startsWith('packages/patch/src/domain/'),
      ),
    'patch 基础设施层不反向依赖应用层',
  );
});

test('架构分层：tools 包契约 / 内置工具用例 / MCP 适配器', async () => {
  await assertImportsAllowed(
    'packages/tools/src',
    (rel) => rel.includes('/domain/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) return Boolean(item.resolved?.startsWith('packages/tools/src/domain/'));
      if (item.specifier.startsWith('node:')) return false;
      return ['@loom/protocol', '@loom/patch', '@loom/sandbox'].includes(item.specifier);
    },
    'tools 领域契约只依赖共享内核与能力端口',
  );
  await assertImportsAllowed(
    'packages/tools/src',
    (rel) => rel.includes('/application/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) {
        return Boolean(
          item.resolved?.startsWith('packages/tools/src/application/') ||
            item.resolved?.startsWith('packages/tools/src/domain/'),
        );
      }
      if (item.specifier.startsWith('node:')) return false;
      return ['@loom/protocol', '@loom/patch', '@loom/sandbox'].includes(item.specifier);
    },
    'tools 内置工具用例不依赖 MCP 传输与 Node IO',
  );
  await assertImportsAllowed(
    'packages/tools/src',
    (rel) => rel.includes('/infrastructure/'),
    (_file, item) =>
      !item.specifier.startsWith('.') ||
      Boolean(
        item.resolved?.startsWith('packages/tools/src/infrastructure/') ||
          item.resolved?.startsWith('packages/tools/src/domain/'),
      ),
    'tools 基础设施层不反向依赖用例层',
  );
});

test('架构分层：sandbox 包纯能力/隔离规则与基础设施适配分离', async () => {
  await assertImportsAllowed(
    'packages/sandbox/src',
    (rel) => rel.includes('/domain/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) return Boolean(item.resolved?.startsWith('packages/sandbox/src/domain/'));
      return item.specifier === '@loom/protocol';
    },
    'sandbox 领域层不依赖 Node IO 与适配器',
  );
  await assertImportsAllowed(
    'packages/sandbox/src',
    (rel) => rel.includes('/infrastructure/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) {
        return Boolean(
          item.resolved?.startsWith('packages/sandbox/src/infrastructure/') ||
            item.resolved?.startsWith('packages/sandbox/src/domain/'),
        );
      }
      return item.specifier.startsWith('node:') || item.specifier.startsWith('@loom/');
    },
    'sandbox 基础设施层只依赖领域层与运行环境',
  );
});

test('架构分层：context 包摘要领域规则与上下文装配应用服务分离', async () => {
  await assertImportsAllowed(
    'packages/context/src',
    (rel) => rel.includes('/domain/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) {
        return Boolean(item.resolved?.startsWith('packages/context/src/domain/'));
      }
      if (item.specifier.startsWith('node:')) return false;
      return item.specifier === '@loom/protocol';
    },
    'context 领域层保持纯函数',
  );
  await assertImportsAllowed(
    'packages/context/src',
    (rel) => rel.includes('/application/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) {
        return Boolean(
          item.resolved?.startsWith('packages/context/src/application/') ||
            item.resolved?.startsWith('packages/context/src/domain/') ||
            item.resolved?.startsWith('prompts/'),
        );
      }
      if (item.specifier.startsWith('node:')) return false;
      return item.specifier === '@loom/protocol';
    },
    'context 应用层只编排领域规则与 Prompt 契约',
  );
});

test('架构分层：indexer / evals 领域模型与基础设施适配分离', async () => {
  await assertImportsAllowed(
    'packages/indexer/src',
    (rel) => rel.includes('/domain/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) return Boolean(item.resolved?.startsWith('packages/indexer/src/domain/'));
      if (item.specifier.startsWith('node:')) return false;
      return item.specifier === '@loom/protocol';
    },
    'indexer 领域模型不依赖解析/向量库 IO',
  );
  await assertImportsAllowed(
    'packages/indexer/src',
    (rel) => rel.includes('/infrastructure/'),
    (_file, item) => {
      if (!item.specifier.startsWith('.')) return true;
      return Boolean(
        item.resolved?.startsWith('packages/indexer/src/infrastructure/') ||
          item.resolved?.startsWith('packages/indexer/src/domain/'),
      );
    },
    'indexer 基础设施层不反向依赖上层',
  );
  await assertImportsAllowed(
    'packages/evals/src',
    (rel) => rel.includes('/domain/'),
    (_file, item) => {
      if (item.specifier.startsWith('.')) return Boolean(item.resolved?.startsWith('packages/evals/src/domain/'));
      if (item.specifier.startsWith('node:')) return false;
      return item.specifier === '@loom/protocol' || item.specifier === '@loom/gateway';
    },
    'evals 领域模型保持纯规则',
  );
  await assertImportsAllowed(
    'packages/evals/src',
    (rel) => rel.includes('/infrastructure/'),
    (_file, item) => {
      if (!item.specifier.startsWith('.')) return true;
      return Boolean(
        item.resolved?.startsWith('packages/evals/src/infrastructure/') ||
          item.resolved?.startsWith('packages/evals/src/domain/'),
      );
    },
    'evals 基础设施层不反向依赖上层',
  );
});

interface PackageManifest {
  name: string;
  dir: string;
  deps: string[];
}

async function loadWorkspacePackages(): Promise<PackageManifest[]> {
  const manifests: PackageManifest[] = [];
  for (const container of ['packages', 'apps']) {
    const containerDir = path.join(repoRoot, container);
    let entries;
    try {
      entries = await fs.readdir(containerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(containerDir, entry.name);
      try {
        const raw = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')) as {
          name?: string;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        if (!raw.name) continue;
        const deps = Object.keys({ ...(raw.dependencies ?? {}), ...(raw.devDependencies ?? {}) }).filter(
          (name) => name.startsWith('@loom/'),
        );
        manifests.push({ name: raw.name, dir: normalize(path.relative(repoRoot, dir)), deps });
      } catch {
        // 非 workspace 包跳过。
      }
    }
  }
  return manifests;
}

test('架构边界：共享内核 @loom/protocol 不依赖任何业务包', async () => {
  const manifests = await loadWorkspacePackages();
  const protocol = manifests.find((pkg) => pkg.name === '@loom/protocol');
  assert.ok(protocol, '缺少 @loom/protocol');
  assert.deepEqual(protocol.deps, []);
});

test('架构边界：workspace 包依赖图无循环依赖', async () => {
  const manifests = await loadWorkspacePackages();
  const graph = new Map(manifests.map((pkg) => [pkg.name, pkg.deps]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const cycles: string[] = [];

  const visit = (name: string): void => {
    const current = state.get(name);
    if (current === 'done') return;
    if (current === 'visiting') {
      const from = stack.indexOf(name);
      cycles.push([...stack.slice(from), name].join(' -> '));
      return;
    }
    state.set(name, 'visiting');
    stack.push(name);
    for (const dep of graph.get(name) ?? []) {
      if (graph.has(dep)) visit(dep);
    }
    stack.pop();
    state.set(name, 'done');
  };
  for (const pkg of manifests) visit(pkg.name);
  assert.deepEqual(cycles, [], `检测到包级循环依赖：${cycles.join('; ')}`);
});
