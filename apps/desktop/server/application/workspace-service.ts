export interface WorkspaceTreeNode {
  name: string;
  path: string;
  kind: 'file' | 'dir';
  children?: WorkspaceTreeNode[];
}

export interface WorkspaceDirectoryReader {
  listDir(rel: string): Promise<Array<{ name: string; kind: 'file' | 'dir'; relPath: string }>>;
}

/** 工作区树用例：按深度与节点预算生成目录树，自动忽略隐藏文件。 */
export async function buildWorkspaceTree(
  workspace: WorkspaceDirectoryReader,
  depth: number,
  maxNodes = 400,
): Promise<WorkspaceTreeNode[]> {
  const budget = { left: maxNodes };
  const build = async (rel: string, level: number): Promise<WorkspaceTreeNode[]> => {
    if (level <= 0 || budget.left <= 0) return [];
    let entries;
    try {
      entries = await workspace.listDir(rel);
    } catch {
      return [];
    }
    const nodes: WorkspaceTreeNode[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.') || budget.left <= 0) continue;
      budget.left--;
      if (entry.kind === 'dir') {
        nodes.push({
          name: entry.name,
          path: entry.relPath,
          kind: 'dir',
          children: await build(entry.relPath, level - 1),
        });
      } else {
        nodes.push({ name: entry.name, path: entry.relPath, kind: 'file' });
      }
    }
    return nodes;
  };
  return build('', depth);
}
