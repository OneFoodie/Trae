import type { Workspace } from '@loom/sandbox';
import { PatchEngineCore } from '../application/patch-engine.ts';
import { ShadowRepo, atomicWriteFile, hashNormalized } from '../infrastructure/shadow.ts';
import { SyntaxValidator } from '../infrastructure/syntax.ts';

export interface PatchEngineOptions {
  shadow?: ShadowRepo;
  validator?: SyntaxValidator;
  validateSyntax?: boolean;
  denyPaths?: (relPath: string) => boolean;
}

/** 组合根：为 PatchEngine 注入默认影子仓库与语法校验适配器。 */
export class PatchEngine extends PatchEngineCore {
  constructor(workspace: Workspace, opts: PatchEngineOptions = {}) {
    super({
      workspace,
      shadow: opts.shadow ?? new ShadowRepo(workspace),
      validator: opts.validator ?? new SyntaxValidator(),
      writeAtomic: atomicWriteFile,
      hash: hashNormalized,
      validateSyntax: opts.validateSyntax ?? true,
      ...(opts.denyPaths ? { denyPaths: opts.denyPaths } : {}),
    });
  }
}
