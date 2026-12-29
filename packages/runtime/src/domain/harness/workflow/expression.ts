/**
 * 工作流表达式：白名单解释器，不依赖 eval / Function。
 * 支持字面量、白名单根路径（inputs/nodes/failure 等）、成员访问、索引、算术与比较逻辑运算，
 * 以及 `{{ expr }}` 文本模板渲染。
 */
export class WorkflowExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowExpressionError';
  }
}

/** 允许作为表达式根的上下文键（白名单，阻断任意全局访问）。 */
const ALLOWED_ROOTS = new Set([
  'inputs',
  'nodes',
  'vars',
  'item',
  'index',
  'result',
  'attempt',
  'attempts',
  'generation',
  'rollbacks',
  'failure',
  'feedback',
  'usage',
  'output',
  'status',
  'runId',
  'workflowId',
]);

type TokenKind =
  | 'number'
  | 'string'
  | 'identifier'
  | 'punct'
  | 'operator'
  | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  pos: number;
}

type AstNode =
  | { kind: 'literal'; value: unknown }
  | { kind: 'identifier'; name: string }
  | { kind: 'member'; object: AstNode; property: AstNode; computed: boolean }
  | { kind: 'array'; items: AstNode[] }
  | { kind: 'unary'; op: string; argument: AstNode }
  | { kind: 'binary'; op: string; left: AstNode; right: AstNode };

const MULTI_CHAR_OPS = ['===', '!==', '==', '!=', '>=', '<=', '&&', '||'];
const SINGLE_CHAR_OPS = new Set(['!', '>', '<', '+', '-', '*', '/', '%']);
const PUNCT_CHARS = new Set(['(', ')', '[', ']', '.', ',']);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let start = ++i;
      let value = '';
      let closed = false;
      while (i < source.length) {
        const current = source[i]!;
        if (current === '\\') {
          const next = source[i + 1];
          if (next === undefined) break;
          if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else if (next === 'r') value += '\r';
          else value += next;
          i += 2;
          continue;
        }
        if (current === quote) {
          closed = true;
          i++;
          break;
        }
        value += current;
        i++;
      }
      if (!closed) throw new WorkflowExpressionError(`字符串未闭合（位置 ${start - 1}）`);
      tokens.push({ kind: 'string', value, pos: start - 1 });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < source.length && /[0-9.]/.test(source[i]!)) i++;
      tokens.push({ kind: 'number', value: source.slice(start, i), pos: start });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
      tokens.push({ kind: 'identifier', value: source.slice(start, i), pos: start });
      continue;
    }
    const two = source.slice(i, i + 2);
    const three = source.slice(i, i + 3);
    if (MULTI_CHAR_OPS.includes(three)) {
      tokens.push({ kind: 'operator', value: three, pos: i });
      i += 3;
      continue;
    }
    if (MULTI_CHAR_OPS.includes(two)) {
      tokens.push({ kind: 'operator', value: two, pos: i });
      i += 2;
      continue;
    }
    if (SINGLE_CHAR_OPS.has(ch)) {
      tokens.push({ kind: 'operator', value: ch, pos: i });
      i++;
      continue;
    }
    if (PUNCT_CHARS.has(ch)) {
      tokens.push({ kind: 'punct', value: ch, pos: i });
      i++;
      continue;
    }
    throw new WorkflowExpressionError(`非法字符 '${ch}'（位置 ${i}）`);
  }
  tokens.push({ kind: 'eof', value: '', pos: source.length });
  return tokens;
}

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): AstNode {
    const node = this.parseOr();
    if (this.peek().kind !== 'eof') {
      throw new WorkflowExpressionError(`多余的内容 '${this.peek().value}'（位置 ${this.peek().pos}）`);
    }
    return node;
  }

  private peek(): Token {
    return this.tokens[this.index] ?? { kind: 'eof', value: '', pos: 0 };
  }

  private next(): Token {
    const token = this.peek();
    this.index++;
    return token;
  }

  private matchOperator(...ops: string[]): string | null {
    const token = this.peek();
    if (token.kind === 'operator' && ops.includes(token.value)) {
      this.index++;
      return token.value;
    }
    return null;
  }

  private expectPunct(value: string): void {
    const token = this.next();
    if (token.kind !== 'punct' || token.value !== value) {
      throw new WorkflowExpressionError(`期望 '${value}'，实际 '${token.value || 'EOF'}'（位置 ${token.pos}）`);
    }
  }

  private parseOr(): AstNode {
    let left = this.parseAnd();
    while (this.matchOperator('||')) {
      left = { kind: 'binary', op: '||', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): AstNode {
    let left = this.parseEquality();
    while (this.matchOperator('&&')) {
      left = { kind: 'binary', op: '&&', left, right: this.parseEquality() };
    }
    return left;
  }

  private parseEquality(): AstNode {
    let left = this.parseRelational();
    while (true) {
      const op = this.matchOperator('===', '!==', '==', '!=');
      if (!op) break;
      left = { kind: 'binary', op, left, right: this.parseRelational() };
    }
    return left;
  }

  private parseRelational(): AstNode {
    let left = this.parseAdditive();
    while (true) {
      const op = this.matchOperator('>=', '<=', '>', '<');
      if (!op) break;
      left = { kind: 'binary', op, left, right: this.parseAdditive() };
    }
    return left;
  }

  private parseAdditive(): AstNode {
    let left = this.parseMultiplicative();
    while (true) {
      const op = this.matchOperator('+', '-');
      if (!op) break;
      left = { kind: 'binary', op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): AstNode {
    let left = this.parseUnary();
    while (true) {
      const op = this.matchOperator('*', '/', '%');
      if (!op) break;
      left = { kind: 'binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): AstNode {
    const op = this.matchOperator('!', '-');
    if (op) return { kind: 'unary', op, argument: this.parseUnary() };
    return this.parsePostfix();
  }

  private parsePostfix(): AstNode {
    let node = this.parsePrimary();
    while (true) {
      const token = this.peek();
      if (token.kind === 'punct' && token.value === '.') {
        this.index++;
        const property = this.next();
        if (property.kind !== 'identifier') {
          throw new WorkflowExpressionError(`成员访问后期望属性名（位置 ${property.pos}）`);
        }
        node = {
          kind: 'member',
          object: node,
          property: { kind: 'literal', value: property.value },
          computed: false,
        };
        continue;
      }
      if (token.kind === 'punct' && token.value === '[') {
        this.index++;
        const property = this.parseOr();
        this.expectPunct(']');
        node = { kind: 'member', object: node, property, computed: true };
        continue;
      }
      break;
    }
    return node;
  }

  private parsePrimary(): AstNode {
    const token = this.next();
    if (token.kind === 'number') {
      const value = Number(token.value);
      if (Number.isNaN(value)) {
        throw new WorkflowExpressionError(`非法数字 '${token.value}'（位置 ${token.pos}）`);
      }
      return { kind: 'literal', value };
    }
    if (token.kind === 'string') return { kind: 'literal', value: token.value };
    if (token.kind === 'identifier') {
      if (token.value === 'true') return { kind: 'literal', value: true };
      if (token.value === 'false') return { kind: 'literal', value: false };
      if (token.value === 'null') return { kind: 'literal', value: null };
      if (token.value === 'undefined') return { kind: 'literal', value: undefined };
      if (!ALLOWED_ROOTS.has(token.value)) {
        throw new WorkflowExpressionError(`未知标识符 '${token.value}'（位置 ${token.pos}）`);
      }
      return { kind: 'identifier', name: token.value };
    }
    if (token.kind === 'punct' && token.value === '(') {
      const inner = this.parseOr();
      this.expectPunct(')');
      return inner;
    }
    if (token.kind === 'punct' && token.value === '[') {
      const items: AstNode[] = [];
      if (this.peek().kind === 'punct' && this.peek().value === ']') {
        this.index++;
        return { kind: 'array', items };
      }
      while (true) {
        items.push(this.parseOr());
        const next = this.peek();
        if (next.kind === 'punct' && next.value === ',') {
          this.index++;
          if (this.peek().kind === 'punct' && this.peek().value === ']') break;
          continue;
        }
        break;
      }
      this.expectPunct(']');
      return { kind: 'array', items };
    }
    throw new WorkflowExpressionError(
      `非法表达式起始 '${token.value || 'EOF'}'（位置 ${token.pos}）`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getMember(base: unknown, key: unknown): unknown {
  if (base === null || base === undefined) return undefined;
  if (Array.isArray(base)) {
    if (key === 'length') return base.length;
    const index = typeof key === 'number' ? key : Number(key);
    if (Number.isInteger(index) && index >= 0 && index < base.length) return base[index];
    return undefined;
  }
  if (typeof base === 'string') {
    if (key === 'length') return base.length;
    const index = typeof key === 'number' ? key : Number(key);
    if (Number.isInteger(index) && index >= 0 && index < base.length) return base[index];
    return undefined;
  }
  if (isRecord(base)) {
    const property = String(key);
    if (property === '__proto__' || property === 'constructor' || property === 'prototype') {
      return undefined;
    }
    return Object.hasOwn(base, property) ? base[property] : undefined;
  }
  return undefined;
}

function evaluateNode(node: AstNode, scope: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'identifier':
      return Object.hasOwn(scope, node.name) ? scope[node.name] : undefined;
    case 'array':
      return node.items.map((item) => evaluateNode(item, scope));
    case 'member': {
      const object = evaluateNode(node.object, scope);
      const property = evaluateNode(node.property, scope);
      return getMember(object, property);
    }
    case 'unary': {
      const value = evaluateNode(node.argument, scope);
      if (node.op === '!') return !value;
      if (node.op === '-') return -Number(value ?? 0);
      return value;
    }
    case 'binary': {
      if (node.op === '&&') {
        const left = evaluateNode(node.left, scope);
        return left ? evaluateNode(node.right, scope) : left;
      }
      if (node.op === '||') {
        const left = evaluateNode(node.left, scope);
        return left ? left : evaluateNode(node.right, scope);
      }
      const left = evaluateNode(node.left, scope);
      const right = evaluateNode(node.right, scope);
      switch (node.op) {
        case '===':
          return left === right;
        case '!==':
          return left !== right;
        case '==':
          // eslint-disable-next-line eqeqeq
          return left == right;
        case '!=':
          // eslint-disable-next-line eqeqeq
          return left != right;
        case '>':
          return Number(left) > Number(right);
        case '>=':
          return Number(left) >= Number(right);
        case '<':
          return Number(left) < Number(right);
        case '<=':
          return Number(left) <= Number(right);
        case '+':
          if (typeof left === 'string' || typeof right === 'string') {
            return `${left ?? ''}${right ?? ''}`;
          }
          return Number(left ?? 0) + Number(right ?? 0);
        case '-':
          return Number(left ?? 0) - Number(right ?? 0);
        case '*':
          return Number(left ?? 0) * Number(right ?? 0);
        case '/':
          return Number(left ?? 0) / Number(right ?? 0);
        case '%':
          return Number(left ?? 0) % Number(right ?? 0);
        default:
          throw new WorkflowExpressionError(`不支持的运算符 '${node.op}'`);
      }
    }
  }
}

/** 去掉表达式外层可选的 `{{ ... }}` 包裹。 */
export function normalizeExpressionSource(expression: string): string {
  const trimmed = expression.trim();
  const match = /^\{\{([\s\S]*)\}\}$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

export type WorkflowExpressionScope = Record<string, unknown>;

/** 求值单个表达式并返回原始值（非字符串模板）。 */
export function evaluateWorkflowExpression(
  expression: string,
  scope: WorkflowExpressionScope,
): unknown {
  const source = normalizeExpressionSource(expression);
  if (source.length === 0) return undefined;
  const parser = new Parser(tokenize(source));
  const ast = parser.parse();
  return evaluateNode(ast, scope);
}

/** 求值条件表达式（按 JS 真值语义）。 */
export function evaluateWorkflowCondition(
  expression: string | undefined,
  scope: WorkflowExpressionScope,
): boolean {
  if (expression === undefined || expression.trim().length === 0) return true;
  return Boolean(evaluateWorkflowExpression(expression, scope));
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 渲染 `{{ expr }}` 模板；无模板占位时原样返回。 */
export function renderWorkflowTemplate(
  template: string,
  scope: WorkflowExpressionScope,
): string {
  if (!template.includes('{{')) return template;
  return template.replace(/\{\{([\s\S]*?)\}\}/g, (_match, raw: string) => {
    const value = evaluateWorkflowExpression(raw, scope);
    return formatValue(value);
  });
}

/**
 * 解析可能为整段表达式（`{{ inputs.items }}`）或普通模板的值：
 * 整段为单个占位符时返回原始类型，否则返回渲染后的字符串。
 */
export function resolveWorkflowValue(
  input: string,
  scope: WorkflowExpressionScope,
): unknown {
  const trimmed = input.trim();
  const whole = /^\{\{([\s\S]*)\}\}$/.exec(trimmed);
  if (whole && !whole[1]!.includes('}}')) {
    return evaluateWorkflowExpression(whole[1]!, scope);
  }
  return renderWorkflowTemplate(input, scope);
}
