import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  attachmentExtension,
  extensionForImageMime,
  isValidAttachmentId,
  parseAttachmentUpload,
  type AllowedImageMimeType,
  type AttachmentInfo,
} from '../domain/attachments.ts';

/** 附件本地存储（图片与文本文件）：`<dir>/<id>.<ext>` + `<dir>/<id>.json` 元数据。 */
export class FileAttachmentStore {
  constructor(readonly dir: string) {}

  async save(raw: unknown): Promise<AttachmentInfo> {
    const parsed = parseAttachmentUpload(
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { dataUrl?: unknown; base64?: unknown; mimeType?: unknown; name?: unknown })
        : {},
    );
    const data = Buffer.from(parsed.base64, 'base64');
    if (data.length !== parsed.bytes) {
      throw new Error(parsed.kind === 'image' ? '图片数据长度校验失败' : '附件数据长度校验失败');
    }
    if (parsed.kind === 'file' && data.includes(0)) {
      throw new Error('附件必须是文本文件，不能包含二进制内容');
    }
    const id = `att-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const ext = attachmentExtension(parsed);
    const file = path.join(this.dir, `${id}${ext}`);
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(file, data);
    const info: AttachmentInfo = {
      id,
      kind: parsed.kind,
      mimeType: parsed.mimeType,
      bytes: data.length,
      ext,
      ...(parsed.name ? { name: parsed.name } : {}),
    };
    await fs.writeFile(this.metaPathFor(id), `${JSON.stringify(info)}\n`, 'utf8');
    return info;
  }

  async read(id: string): Promise<{ info: AttachmentInfo; data: Buffer }> {
    if (!isValidAttachmentId(id)) throw new Error('非法的附件 ID');
    let info: AttachmentInfo;
    try {
      const raw = await fs.readFile(this.metaPathFor(id), 'utf8');
      info = JSON.parse(raw) as AttachmentInfo;
    } catch {
      throw new Error('附件不存在');
    }
    if (!info || (info.kind !== 'image' && info.kind !== 'file') || typeof info.mimeType !== 'string') {
      throw new Error('附件元数据无效');
    }
    const ext =
      typeof info.ext === 'string' && info.ext.length > 0
        ? info.ext
        : info.kind === 'image'
          ? extensionForImageMime(info.mimeType as AllowedImageMimeType)
          : '.txt';
    try {
      const data = await fs.readFile(path.join(this.dir, `${id}${ext}`));
      return { info, data };
    } catch {
      throw new Error('附件文件不存在');
    }
  }

  private metaPathFor(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }
}
