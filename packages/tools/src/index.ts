import { ToolRegistry } from './domain/registry.ts';
import { readFileTool } from './application/builtin/read-file.ts';
import { listDirTool } from './application/builtin/list-dir.ts';
import { grepTool } from './application/builtin/grep.ts';
import { runCommandTool } from './application/builtin/run-command.ts';
import { taskTodoTool } from './application/builtin/task-todo.ts';
import { readArtifactTool } from './application/builtin/read-artifact.ts';
import { editFileTool } from './application/builtin/edit-file.ts';
import { applyPatchTool } from './application/builtin/apply-patch.ts';
import { searchCodeTool } from './application/builtin/search-code.ts';
import { spawnAgentTool } from './application/builtin/spawn-agent.ts';
import { globTool } from './application/builtin/glob.ts';
import { writeFileTool } from './application/builtin/write-file.ts';
import { askUserTool } from './application/builtin/ask-user.ts';
import { fetchUrlTool } from './application/builtin/fetch-url.ts';
import { toolSearchTool } from './application/builtin/tool-search.ts';
import { mcpCallTool } from './application/builtin/mcp-call.ts';
import { skillTool } from './application/builtin/skill.ts';
import { deleteFileTool } from './application/builtin/delete-file.ts';
import { webSearchTool } from './application/builtin/web-search.ts';
import { runWorkflowTool } from './application/builtin/run-workflow.ts';
import { workflowControlTool } from './application/builtin/workflow-control.ts';

export * from './domain/tool.ts';
export * from './domain/registry.ts';
export * from './infrastructure/mcp.ts';
export {
  readFileTool,
  listDirTool,
  grepTool,
  runCommandTool,
  taskTodoTool,
  readArtifactTool,
  editFileTool,
  applyPatchTool,
  searchCodeTool,
  spawnAgentTool,
  globTool,
  writeFileTool,
  askUserTool,
  fetchUrlTool,
  toolSearchTool,
  mcpCallTool,
  skillTool,
  deleteFileTool,
  webSearchTool,
  runWorkflowTool,
  workflowControlTool,
};

/** 内置工具集：注册顺序固定，新增工具追加到末尾，保证 prompt 前缀稳定。 */
export function createBuiltinRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register(readFileTool)
    .register(listDirTool)
    .register(grepTool)
    .register(runCommandTool)
    .register(taskTodoTool)
    .register(readArtifactTool)
    .register(editFileTool)
    .register(applyPatchTool)
    .register(searchCodeTool)
    .registerDeferred(spawnAgentTool)
    .registerDeferred(globTool)
    .registerDeferred(writeFileTool)
    .registerDeferred(askUserTool)
    .registerDeferred(fetchUrlTool)
    .register(toolSearchTool)
    .registerDeferred(mcpCallTool)
    .register(skillTool)
    .registerDeferred(deleteFileTool)
    .registerDeferred(webSearchTool)
    .register(runWorkflowTool)
    .register(workflowControlTool);
}
