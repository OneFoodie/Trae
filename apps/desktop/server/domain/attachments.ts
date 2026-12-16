/** 图片/截图/文本附件领域规则：白名单类型、大小限制与 base64 校验。 */

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
/** 非图片文本附件大小上限（1MB）。 */
export const MAX_FILE_ATTACHMENT_BYTES = 1024 * 1024;
export const ATTACHMENT_ID_PATTERN = /^att-[a-z0-9-]{4,64}$/;

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

/** 允许以文本附件形式上传的文件扩展名（F-18）。 */
export const ALLOWED_FILE_EXTENSIONS = [
  '.txt',
  '.md',
  '.json',
  '.log',
  '.csv',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.css',
  '.html',
  '.xml',
  '.yaml',
  '.yml',
  '.toml',
  '.sh',
  '.ps1',
] as const;

export interface AttachmentInfo {
  id: string;
  kind: 'image' | 'file';
  mimeType: string;
  bytes: number;
  name?: string;
  /** 存储扩展名（由上传文件名或 MIME 推导），用于回读附件。 */
  ext?: string;
}

export interface ParsedImageUpload {
  mimeType: AllowedImageMimeType;
  base64: string;
  bytes: number;
  name?: string;
}

export interface ParsedFileUpload {
  kind: 'file';
  mimeType: string;
  base64: string;
  bytes: number;
  name?: string;
  ext: string;
}

export type ParsedAttachmentUpload =
  | ({ kind: 'image' } & ParsedImageUpload)
  | ParsedFileUpload;

export function isAllowedImageMimeType(value: string): value is AllowedImageMimeType {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

export function extensionOfName(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx <= 0) return '';
  return name.slice(idx).toLowerCase();
}

export function isAllowedFileExtension(ext: string): boolean {
  return (ALLOWED_FILE_EXTENSIONS as readonly string[]).includes(ext.toLowerCase());
}

function guessMimeFromExt(ext: string): string {
  switch (ext) {
    case '.md':
      return 'text/markdown';
    case '.json':
      return 'application/json';
    case '.csv':
      return 'text/csv';
    case '.html':
      return 'text/html';
    case '.xml':
      return 'application/xml';
    case '.yaml':
    case '.yml':
      return 'application/yaml';
    default:
      return 'text/plain';
  }
}

/** 解析非图片文本附件（按扩展名白名单校验，要求为文本内容且不超过 1MB）。 */
export function parseFileUpload(raw: {
  dataUrl?: unknown;
  base64?: unknown;
  mimeType?: unknown;
  name?: unknown;
}): ParsedFileUpload {
  let base64 = '';
  let mimeType = '';
  if (typeof raw.dataUrl === 'string') {
    const match = /^data:([^;,]+)?;base64,([\s\S]+)$/.exec(raw.dataUrl.trim());
    if (!match) throw new Error('附件数据格式无效（需要 data:<mime>;base64,...）');
    mimeType = (match[1] ?? '').trim().toLowerCase();
    base64 = (match[2] ?? '').replace(/\s+/g, '');
  } else if (typeof raw.base64 === 'string') {
    mimeType = typeof raw.mimeType === 'string' ? raw.mimeType.trim().toLowerCase() : '';
    base64 = raw.base64.replace(/\s+/g, '');
  } else {
    throw new Error('缺少附件数据');
  }
  const name = sanitizeName(raw.name) ?? 'attachment.txt';
  const ext = extensionOfName(name);
  if (!isAllowedFileExtension(ext)) {
    throw new Error(`不支持的文件类型：${ext || '无扩展名'}（支持 txt/md/json/log/csv/源码等文本文件）`);
  }
  if (
    mimeType &&
    !mimeType.startsWith('text/') &&
    mimeType !== 'application/json' &&
    mimeType !== 'application/xml' &&
    mimeType !== 'application/yaml'
  ) {
    throw new Error('仅支持文本类文件附件');
  }
  if (base64.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('附件 base64 内容无效');
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((base64.length * 3) / 4) - padding;
  if (bytes <= 0) throw new Error('附件内容为空');
  if (bytes > MAX_FILE_ATTACHMENT_BYTES) {
    throw new Error(`附件过大（最多 ${MAX_FILE_ATTACHMENT_BYTES / 1024 / 1024}MB）`);
  }
  return {
    kind: 'file',
    mimeType: mimeType || guessMimeFromExt(ext),
    base64,
    bytes,
    name,
    ext,
  };
}

/** 统一附件上传解析：图片走图片规则，其它按文本文件白名单规则。 */
export function parseAttachmentUpload(raw: {
  dataUrl?: unknown;
  base64?: unknown;
  mimeType?: unknown;
  name?: unknown;
}): ParsedAttachmentUpload {
  let mimeType = '';
  if (typeof raw.dataUrl === 'string') {
    const match = /^data:([^;,]+)?;base64,/.exec(raw.dataUrl.trim());
    mimeType = (match?.[1] ?? '').trim().toLowerCase();
  } else if (typeof raw.mimeType === 'string') {
    mimeType = raw.mimeType.trim().toLowerCase();
  }
  if (isAllowedImageMimeType(mimeType)) {
    return { kind: 'image', ...parseImageUpload(raw) };
  }
  if (mimeType.startsWith('image/')) {
    throw new Error('仅支持 PNG / JPEG / WebP / GIF 图片');
  }
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!isAllowedImageMimeType(mimeType) && name) {
    const ext = extensionOfName(name);
    const maybeImageByExt =
      ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif';
    if (maybeImageByExt && !mimeType) {
      throw new Error('图片附件请提供正确 MIME 类型（PNG / JPEG / WebP / GIF）');
    }
    if (maybeImageByExt) return { kind: 'image', ...parseImageUpload(raw) };
  }
  return parseFileUpload(raw);
}

export function isValidAttachmentId(id: string): boolean {
  return ATTACHMENT_ID_PATTERN.test(id);
}

function sanitizeName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed.slice(0, 200);
}

/** 解析上传请求（支持 dataUrl 或 base64+mimeType），拒绝非图片与超大内容。 */
export function parseImageUpload(raw: {
  dataUrl?: unknown;
  base64?: unknown;
  mimeType?: unknown;
  name?: unknown;
}): ParsedImageUpload {
  let mimeType = '';
  let base64 = '';
  if (typeof raw.dataUrl === 'string') {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(raw.dataUrl.trim());
    if (!match) throw new Error('图片数据格式无效（需要 data:<mime>;base64,...）');
    mimeType = (match[1] ?? '').trim().toLowerCase();
    base64 = (match[2] ?? '').replace(/\s+/g, '');
  } else if (typeof raw.base64 === 'string') {
    mimeType = typeof raw.mimeType === 'string' ? raw.mimeType.trim().toLowerCase() : '';
    base64 = raw.base64.replace(/\s+/g, '');
  } else {
    throw new Error('缺少图片数据');
  }
  if (!isAllowedImageMimeType(mimeType)) {
    throw new Error('仅支持 PNG / JPEG / WebP / GIF 图片');
  }
  if (base64.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('图片 base64 内容无效');
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((base64.length * 3) / 4) - padding;
  if (bytes <= 0) throw new Error('图片内容为空');
  if (bytes > MAX_ATTACHMENT_BYTES) {
    throw new Error(`图片过大（最多 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB）`);
  }
  const name = sanitizeName(raw.name);
  return { mimeType, base64, bytes, ...(name ? { name } : {}) };
}

/** 附件存储扩展名（非图片按白名单扩展名，图片按 MIME）。 */
export function attachmentExtension(parsed: ParsedAttachmentUpload): string {
  if (parsed.kind === 'file') return parsed.ext;
  return extensionForImageMime(parsed.mimeType);
}

export function extensionForImageMime(mimeType: AllowedImageMimeType): string {
  switch (mimeType) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
  }
}
