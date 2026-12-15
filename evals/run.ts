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
    },
  });
  const suite = await loadSuite(values.suite ?? 'evals/cases/basic-suite.json');
  const suiteName = suite.name ?? path.basename(values.suite ?? 'suite');
  const result = await runSuite(suiteName, suite.cases, {
    onCase: (item) => {
      console.log(`${item.passed ? 'PASS' : 'FAIL'} ${item.id} ...`);
    },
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
