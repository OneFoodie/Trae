import { createElement, Fragment, useMemo, useState, type ReactNode } from 'react';
import {
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInlineNode,
  type MarkdownListItem,
  type MarkdownTableAlign,
} from './markdown.ts';

function renderInline(nodes: MarkdownInlineNode[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case 'text':
        return node.text;
      case 'break':
        return <br key={key} />;
      case 'code':
        return (
          <code key={key} className="md-inline-code">
            {node.text}
          </code>
        );
      case 'strong':
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case 'del':
        return <del key={key}>{renderInline(node.children, key)}</del>;
      case 'link':
        return (
          <a key={key} href={node.href} target="_blank" rel="noreferrer noopener">
            {renderInline(node.children, key)}
          </a>
        );
      default:
        return null;
    }
  });
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    try {
      void navigator.clipboard?.writeText(code).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      });
    } catch {
      // 剪贴板不可用时保持安静。
    }
  };
  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span>{language.length > 0 ? language : 'text'}</span>
        <button type="button" className="md-code-copy" onClick={copy}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderListItems(items: MarkdownListItem[], keyPrefix: string): ReactNode[] {
  return items.map((item, index) => {
    const key = `${keyPrefix}-${index}`;
    return (
      <li key={key} className={`md-li ${item.checked !== null ? 'md-task-item' : ''}`}>
        {item.checked !== null && (
          <span className={`md-task-box ${item.checked ? 'done' : ''}`} aria-hidden="true">
            {item.checked ? '✓' : ''}
          </span>
        )}
        <span className="md-li-content">{renderInline(item.children, key)}</span>
        {item.sublists.map((sublist, subIndex) => (
          <Fragment key={`${key}-sub-${subIndex}`}>
            {renderList(sublist, `${key}-sub-${subIndex}`)}
          </Fragment>
        ))}
      </li>
    );
  });
}

function renderList(block: Extract<MarkdownBlock, { type: 'list' }>, key: string): ReactNode {
  const Tag = block.ordered ? 'ol' : 'ul';
  return (
    <Tag key={key} className={`md-list ${block.ordered ? 'md-ol' : 'md-ul'}`}>
      {renderListItems(block.items, key)}
    </Tag>
  );
}

function renderTable(
  block: Extract<MarkdownBlock, { type: 'table' }>,
  key: string,
): ReactNode {
  const alignStyle = (align: MarkdownTableAlign) =>
    align ? { textAlign: align } : undefined;
  return (
    <div key={key} className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {block.headers.map((cell, index) => (
              <th key={index} style={alignStyle(block.align[index] ?? null)}>
                {renderInline(cell, `${key}-h-${index}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} style={alignStyle(block.align[cellIndex] ?? null)}>
                  {renderInline(cell, `${key}-${rowIndex}-${cellIndex}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderBlock(block: MarkdownBlock, key: string): ReactNode {
  switch (block.type) {
    case 'paragraph':
      return (
        <p key={key} className="md-p">
          {renderInline(block.children, key)}
        </p>
      );
    case 'heading': {
      const level = Math.min(6, Math.max(1, block.level));
      return createElement(
        `h${level}`,
        { key, className: `md-h md-h${level}` },
        renderInline(block.children, key),
      );
    }
    case 'code':
      return <CodeBlock key={key} language={block.language} code={block.code} />;
    case 'list':
      return renderList(block, key);
    case 'blockquote':
      return (
        <blockquote key={key} className="md-blockquote">
          {block.blocks.map((child, index) => renderBlock(child, `${key}-${index}`))}
        </blockquote>
      );
    case 'hr':
      return <hr key={key} className="md-hr" />;
    case 'table':
      return renderTable(block, key);
    default:
      return null;
  }
}

export function MarkdownContent({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return (
    <div className={`md-content${className ? ` ${className}` : ''}`}>
      {blocks.map((block, index) => renderBlock(block, `md-${index}`))}
    </div>
  );
}
