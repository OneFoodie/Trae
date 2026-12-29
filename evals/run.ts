#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  compareSuites,
  formatComparison,
  formatSuiteResult,
  runSuite,
  type EvalCase,
  type EvalSuiteResult,
} from '@loom/evals';

interface SuiteFile {
  name?: string;
  cases: EvalCase[];
}

const CONTEXT_STRATEGIES = ['off', 'elide', 'recoverable', 'summarize', 'staged'] as const;
type ContextStrategyValue = (typeof CONTEXT_STRATEGIES)[number];

async function loadSuite(filePath: string): Promise<SuiteFile> {
  const raw = await fs.readFile(path.resolve(filePath), 'utf8');
  const parsed = JSON.parse(raw) as EvalCase[] | SuiteFile;
  return Array.isArray(parsed) ? { cases: parsed } : parsed;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      suite: { type: 'string', default: 'evals/cases/basic-suite.json' },
      report: { type: 'string' },
      compare: { type: 'string' },
      /** 上下文策略消融：off / elide / recoverable / summarize / staged。 */
      strategy: { type: 'string' },
      /** 覆盖上下文窗口 token 上限（配合 --strategy 做小窗口消融）。 */
      'context-limit': { type: 'string' },
      /** 关闭自动检索注入（隔离观察上下文省略/压缩的 token 效果）。 */
      'no-retrieval': { type: 'boolean', default: false },
    },
  });
  const rawStrategy = values.strategy;
  if (
    rawStrategy !== undefined &&
    !CONTEXT_STRATEGIES.includes(rawStrategy as ContextStrategyValue)
  ) {
    throw new Error(`未知上下文策略: ${rawStrategy}（可选: ${CONTEXT_STRATEGIES.join('/')}）`);
  }
  const contextStrategy =
    rawStrategy !== undefined ? (rawStrategy as ContextStrategyValue) : undefined;
  const rawLimit = values['context-limit'];
  const contextLimitTokens = rawLimit !== undefined ? Number(rawLimit) : undefined;
  if (
    contextLimitTokens !== undefined &&
    (!Number.isFinite(contextLimitTokens) || contextLimitTokens <= 0)
  ) {
    throw new Error(`--context-limit 必须是正整数: ${rawLimit}`);
  }
  const suite = await loadSuite(values.suite ?? 'evals/cases/basic-suite.json');
  const suiteName = suite.name ?? path.basename(values.suite ?? 'suite');
  const result = await runSuite(suiteName, suite.cases, {
    onCase: (item) => {
      console.log(`${item.passed ? 'PASS' : 'FAIL'} ${item.id} ...`);
    },
    ...(contextStrategy !== undefined ? { contextStrategy } : {}),
    ...(contextLimitTokens !== undefined ? { contextLimitTokens } : {}),
    ...(values['no-retrieval'] ? { retrieval: false } : {}),
  });
  console.log(`\n${formatSuiteResult(result)}`);

  if (values.report) {
    await fs.mkdir(path.dirname(path.resolve(values.report)), { recursive: true });
    await fs.writeFile(path.resolve(values.report), JSON.stringify(result, null, 2), 'utf8');
    console.log(`报告已写入: ${path.resolve(values.report)}`);
  }
  if (values.compare) {
    const baselineRaw = await fs.readFile(path.resolve(values.compare), 'utf8');
    const baseline = JSON.parse(baselineRaw) as EvalSuiteResult;
    console.log(`\nA/B 对比（baseline=${baseline.suiteName} → candidate=${result.suiteName}）`);
    console.log(formatComparison(compareSuites(baseline, result)));
  }
  if (result.summary.passed !== result.summary.total) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
