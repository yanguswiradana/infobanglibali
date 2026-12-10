import type { ReactElement } from "react";
import {
  isAllowedArticleUrl,
  type CanonicalBlock,
  type CanonicalDoc,
  type InlineText,
} from "@ibb/domain";

const MAX_RENDER_DEPTH = 5;

function renderInline(run: InlineText, key: number): ReactElement | string {
  let node: ReactElement | string = run.text;
  for (const mark of run.marks) {
    if (mark.type === "bold") {
      node = <strong key={key}>{node}</strong>;
    } else if (mark.type === "italic") {
      node = <em key={key}>{node}</em>;
    } else if (mark.type === "link" && isAllowedArticleUrl(mark.href)) {
      node = (
        <a key={key} href={mark.href} target="_blank" rel="noopener noreferrer">
          {node}
        </a>
      );
    }
  }
  return node;
}

function renderRuns(runs: InlineText[]): (ReactElement | string)[] {
  return runs.map((run, index) => renderInline(run, index));
}

function renderBlock(
  block: CanonicalBlock,
  key: number,
  depth: number,
): ReactElement | null {
  if (depth > MAX_RENDER_DEPTH) return null;
  switch (block.type) {
    case "paragraph":
      return <p key={key}>{renderRuns(block.text)}</p>;
    case "heading": {
      const level =
        block.level === 1 || block.level === 2 || block.level === 3
          ? block.level
          : 2;
      if (level === 1) return <h1 key={key}>{renderRuns(block.text)}</h1>;
      if (level === 3) return <h3 key={key}>{renderRuns(block.text)}</h3>;
      return <h2 key={key}>{renderRuns(block.text)}</h2>;
    }
    case "bulletList":
      return (
        <ul key={key}>
          {block.items.map((item, index) => (
            <li key={index}>
              {renderRuns(item.text)}
              {(item.children ?? []).map((child, childIndex) =>
                renderBlock(child, childIndex, depth + 1),
              )}
            </li>
          ))}
        </ul>
      );
    case "orderedList":
      return (
        <ol key={key}>
          {block.items.map((item, index) => (
            <li key={index}>
              {renderRuns(item.text)}
              {(item.children ?? []).map((child, childIndex) =>
                renderBlock(child, childIndex, depth + 1),
              )}
            </li>
          ))}
        </ol>
      );
    case "blockquote":
      return (
        <blockquote key={key}>
          {block.blocks.map((paragraph, index) => (
            <p key={index}>{renderRuns(paragraph.text)}</p>
          ))}
        </blockquote>
      );
    default:
      return null;
  }
}

export function ArticleBody({
  doc,
}: {
  doc: CanonicalDoc;
}): ReactElement | null {
  if (!doc || doc.version !== 1 || !Array.isArray(doc.blocks)) return null;
  return (
    <div className="article-body">
      {doc.blocks.map((block, index) => renderBlock(block, index, 0))}
    </div>
  );
}

export function articlePlainText(doc: CanonicalDoc): string {
  if (!doc || doc.version !== 1 || !Array.isArray(doc.blocks)) return "";
  const parts: string[] = [];
  const collectRuns = (runs: InlineText[]) => {
    for (const run of runs) parts.push(run.text);
  };
  const collectBlock = (block: CanonicalBlock, depth: number): void => {
    if (depth > MAX_RENDER_DEPTH) return;
    switch (block.type) {
      case "paragraph":
        collectRuns(block.text);
        break;
      case "heading":
        collectRuns(block.text);
        break;
      case "bulletList":
      case "orderedList":
        for (const item of block.items) {
          collectRuns(item.text);
          for (const child of item.children ?? [])
            collectBlock(child, depth + 1);
        }
        break;
      case "blockquote":
        for (const paragraph of block.blocks) collectRuns(paragraph.text);
        break;
      default:
        break;
    }
  };
  for (const block of doc.blocks) collectBlock(block, 0);
  return parts.join("\n");
}
