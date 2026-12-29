import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { WorkflowDefinition } from '../domain/harness/workflow/definition.ts';
import type { WorkflowEvent, WorkflowEventStore } from '../domain/harness/workflow/state.ts';

/**
 * 工作流事件溯源存储：`.loom/runs/<runId>/events.jsonl` 追加事件，
 * `definition.json` 固定定义快照，支持按 runId 重放恢复与跨进程续跑。
 */
export class WorkflowStore implements WorkflowEventStore {
  constructor(private readonly rootDir: string) {}

  private runDir(runId: string): string {
    return path.join(this.rootDir, runId.replace(/[^A-Za-z0-9._-]/g, '_'));
  }

  private eventsPath(runId: string): string {
    return path.join(this.runDir(runId), 'events.jsonl');
  }

  private definitionPath(runId: string): string {
    return path.join(this.runDir(runId), 'definition.json');
  }

  append(runId: string, event: WorkflowEvent): void {
    mkdirSync(this.runDir(runId), { recursive: true });
    appendFileSync(this.eventsPath(runId), `${JSON.stringify(event)}\n`, 'utf8');
  }

  loadEvents(runId: string): WorkflowEvent[] {
    const file = this.eventsPath(runId);
    if (!existsSync(file)) return [];
    const events: WorkflowEvent[] = [];
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<WorkflowEvent>;
        if (typeof parsed.seq !== 'number' || typeof parsed.type !== 'string' || parsed.data === undefined) {
          continue;
        }
        events.push(parsed as WorkflowEvent);
      } catch {
        // 跳过损坏行（如进程崩溃导致的半行写入），保留其余事件。
      }
    }
    return events.sort((a, b) => a.seq - b.seq);
  }

  saveDefinition(runId: string, definition: WorkflowDefinition): void {
    mkdirSync(this.runDir(runId), { recursive: true });
    writeFileSync(this.definitionPath(runId), JSON.stringify(definition, null, 2), 'utf8');
  }

  loadDefinition(runId: string): WorkflowDefinition | undefined {
    const file = this.definitionPath(runId);
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as WorkflowDefinition;
    } catch {
      return undefined;
    }
  }

  listRunIds(): string[] {
    if (!existsSync(this.rootDir)) return [];
    return readdirSync(this.rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  }
}
