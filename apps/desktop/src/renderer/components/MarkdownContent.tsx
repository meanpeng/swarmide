import React, { cloneElement, createContext, isValidElement, memo, useContext, useMemo } from 'react';
import {
  Block,
  Streamdown,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type Components,
  type StreamdownProps,
  useIsCodeFenceIncomplete,
} from 'streamdown';
import { Check, Copy } from '@/lib/icons';
import { Button } from '@/components/ui';
import { formatLocalFileTitle, isRelativeFileHref, parseLocalFileLink } from '../lib/localFileLink';
import { openLocalFile, showFileContextMenu } from '../lib/localFileOpener';
import { openWebLink } from '../lib/webLinkOpener';
import { isLoopbackUrl } from '../../shared/preview';
import { MarkdownImage } from './MarkdownImage';
import { SeatMention } from './SeatMention';
import { highlightCode, useHighlightLanguage } from './highlight';
import { useCopyFeedback } from './shared';

const LINK_CLS = 'cursor-pointer text-info-subtle-foreground underline decoration-info/40 underline-offset-2 hover:text-info';

/** Directory that relative file links in rendered content resolve against (the project, or the previewed file's folder). */
export const LinkBaseDirContext = createContext<string | null>(null);

export function LocalFileAnchor({
  href,
  localHref,
  interactive = true,
  allowUnknownScheme = true,
  children,
}: {
  href?: string;
  localHref?: string;
  interactive?: boolean;
  allowUnknownScheme?: boolean;
  children: React.ReactNode;
}) {
  const local = parseLocalFileLink(localHref ?? href, useContext(LinkBaseDirContext));
  if (!interactive) {
    return (
      <span
        title={local ? formatLocalFileTitle(local) : undefined}
        className="text-info-subtle-foreground underline decoration-info/40 underline-offset-2"
      >
        {children}
      </span>
    );
  }
  if (local) {
    return (
      <a
        href="#local-file"
        title={formatLocalFileTitle(local)}
        data-testid="markdown-file-link"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openLocalFile(local.path, local.line);
        }}
        onContextMenu={(e) => showFileContextMenu(e, { path: local.path, line: local.line })}
        className={LINK_CLS}
      >
        {children}
      </a>
    );
  }
  if (localHref) return <>{children}</>; // a relative link with no directory to resolve against
  if (!allowUnknownScheme && (!href || !/^https?:\/\//i.test(href))) return <>{children}</>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={(e) => {
        e.stopPropagation();
        if (!href || !isLoopbackUrl(href)) return;
        e.preventDefault();
        openWebLink(href);
      }}
      onContextMenu={(e) => href && /^https?:/i.test(href) && showFileContextMenu(e, { url: href })}
      className="text-info-subtle-foreground underline decoration-info/40 underline-offset-2 hover:text-info"
    >
      {children}
    </a>
  );
}

const CodeBlock = memo(function CodeBlock({
  language,
  code,
  compact = false,
}: {
  language: string | null;
  code: string;
  compact?: boolean;
}) {
  const [copied, copy] = useCopyFeedback(1600, { optimistic: true });
  const isIncomplete = useIsCodeFenceIncomplete();
  const readyLang = useHighlightLanguage(language ?? undefined);
  const highlightedHtml = useMemo(
    () => (isIncomplete || !readyLang ? null : highlightCode(code, readyLang)),
    [code, readyLang, isIncomplete],
  );

  return (
    <div data-testid="markdown-code-block" className={`${compact ? 'my-1.5 rounded-md' : 'my-3 rounded-xl'} overflow-hidden bg-muted`}>
      <div
        className={`flex items-center justify-between border-b border-border bg-muted ${compact ? 'px-2.5 py-1' : 'px-3 py-1.5'} text-xs text-muted-foreground`}
      >
        <span className="font-mono uppercase tracking-wide">{language || 'code'}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={(e) => {
            e.stopPropagation();
            copy(code);
          }}
          className="h-5 gap-1 rounded-sm px-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          {copied ? (
            <>
              <Check className="size-3 text-success-subtle-foreground" />
              <span className="text-success-subtle-foreground">已复制</span>
            </>
          ) : (
            <>
              <Copy className="size-3" />
              <span>复制</span>
            </>
          )}
        </Button>
      </div>
      <pre className={`m-0 overflow-x-auto ${compact ? 'p-2.5' : 'p-3.5'} font-mono text-xs leading-relaxed text-foreground`}>
        {highlightedHtml ? <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightedHtml }} /> : <code>{code}</code>}
      </pre>
    </div>
  );
});

function renderTextWithMentions(text: string, interactive: boolean): React.ReactNode {
  if (!text.includes('@')) return text;
  const regex = /(@[\u4e00-\u9fa5A-Za-z0-9_-]+)/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0,
    key = 0,
    match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const start = match.index;
    if (start > 0 && /[A-Za-z0-9._-]/.test(text[start - 1] ?? '')) continue;
    if (start > lastIndex) nodes.push(<React.Fragment key={key++}>{text.slice(lastIndex, start)}</React.Fragment>);
    nodes.push(<SeatMention key={key++} token={match[0]} interactive={interactive} />);
    lastIndex = start + match[0].length;
  }
  if (!nodes.length) return text;
  if (lastIndex < text.length) nodes.push(<React.Fragment key={key++}>{text.slice(lastIndex)}</React.Fragment>);
  return nodes;
}

const createDecorator =
  (interactive: boolean) =>
  (children: React.ReactNode): React.ReactNode =>
    React.Children.map(children, (c) => (typeof c === 'string' ? renderTextWithMentions(c, interactive) : c));

const LOCAL_IMAGE_PLACEHOLDER = 'https://swarmide.invalid/local-image';

const createLinkComponent = (interactiveLinks: boolean): NonNullable<Components['a']> =>
  function MarkdownLink(props) {
    const localHref = (props as Record<string, unknown>)['data-local-href'];
    return (
      <LocalFileAnchor href={props.href} localHref={typeof localHref === 'string' ? localHref : undefined} interactive={interactiveLinks}>
        {props.children}
      </LocalFileAnchor>
    );
  };

function buildBlockComponents(compact: boolean, interactiveLinks: boolean): Components {
  const decorate = createDecorator(interactiveLinks);
  return {
    p: ({ children }) => (
      <p className={compact ? 'my-1 first:mt-0 last:mb-0 leading-[1.6]' : 'my-2 first:mt-0 last:mb-0 leading-[1.72]'}>
        {decorate(children)}
      </p>
    ),
    h1: ({ children }) => (
      <h1
        className={
          compact
            ? 'mt-2.5 mb-1 first:mt-0 text-sm font-semibold tracking-tight'
            : 'mt-5 mb-2.5 first:mt-0 text-base font-semibold tracking-tight text-foreground'
        }
      >
        {decorate(children)}
      </h1>
    ),
    h2: ({ children }) => (
      <h2
        className={
          compact
            ? 'mt-2 mb-1 first:mt-0 text-ui font-semibold tracking-tight'
            : 'mt-4 mb-2 first:mt-0 text-sm font-semibold tracking-tight text-foreground'
        }
      >
        {decorate(children)}
      </h2>
    ),
    h3: ({ children }) => (
      <h3
        className={
          compact ? 'mt-1.5 mb-0.5 first:mt-0 text-xs font-semibold' : 'mt-3.5 mb-1.5 first:mt-0 text-ui font-semibold text-foreground'
        }
      >
        {decorate(children)}
      </h3>
    ),
    h4: ({ children }) => (
      <h4
        className={
          compact ? 'mt-1.5 mb-0.5 first:mt-0 text-xs font-semibold' : 'mt-3 mb-1 first:mt-0 text-xs font-semibold text-foreground'
        }
      >
        {decorate(children)}
      </h4>
    ),
    strong: ({ children }) => <strong className={compact ? 'font-semibold' : 'font-semibold text-foreground'}>{decorate(children)}</strong>,
    em: ({ children }) => <em className="italic">{decorate(children)}</em>,
    del: ({ children }) => <del className="line-through opacity-75">{decorate(children)}</del>,
    ul: ({ children }) => <ul className={compact ? 'my-1 list-disc space-y-0.5 pl-4' : 'my-2 list-disc space-y-1 pl-5'}>{children}</ul>,
    ol: ({ children }) => (
      <ol className={compact ? 'my-1 list-decimal space-y-0.5 pl-4' : 'my-2 list-decimal space-y-1 pl-5'}>{children}</ol>
    ),
    li: ({ children }) => <li className={compact ? 'leading-[1.55]' : 'leading-[1.68]'}>{decorate(children)}</li>,
    blockquote: ({ children }) => (
      <blockquote
        className={
          compact
            ? 'my-1.5 border-l-2 border-border pl-2.5 text-muted-foreground'
            : 'my-2.5 border-l-2 border-border pl-3.5 text-muted-foreground'
        }
      >
        {children}
      </blockquote>
    ),
    hr: () => <hr className={compact ? 'my-2 border-t border-border' : 'my-4 border-t border-border'} />,
    a: createLinkComponent(interactiveLinks),
    img: (props) => {
      const localSrc = (props as Record<string, unknown>)['data-local-src'];
      const src = typeof props.src === 'string' && props.src !== LOCAL_IMAGE_PLACEHOLDER ? props.src : null;
      return (
        <MarkdownImage
          src={src}
          alt={typeof props.alt === 'string' ? props.alt : ''}
          localPath={typeof localSrc === 'string' ? localSrc : null}
        />
      );
    },
    table: ({ children }) => (
      <div className={`${compact ? 'my-1.5 rounded-md' : 'my-3 rounded-xl'} overflow-x-auto border border-border`}>
        <table className="w-full border-collapse text-left text-xs">{children}</table>
      </div>
    ),
    thead: ({ children }) => <thead className="border-b border-border bg-muted text-muted-foreground">{children}</thead>,
    tbody: ({ children }) => <tbody>{children}</tbody>,
    tr: ({ children }) => <tr>{children}</tr>,
    th: ({ children }) => (
      <th className={`${compact ? 'px-2.5 py-1.5' : 'px-3 py-2'} whitespace-nowrap font-semibold`}>{decorate(children)}</th>
    ),
    td: ({ children }) => (
      <td className={`border-t border-border ${compact ? 'px-2.5 py-1.5' : 'px-3 py-2 text-foreground'} align-top`}>
        {decorate(children)}
      </td>
    ),
    pre: ({ children }) =>
      isValidElement(children) ? (
        cloneElement(children as React.ReactElement<Record<string, unknown>>, { 'data-block': 'true' })
      ) : (
        <>{children}</>
      ),
    code: (props) => {
      const { className, children, node } = props;
      const match = /language-([\w-]+)/.exec(className || '');
      const text = String(children ?? '').replace(/\n$/, '');
      const isBlock =
        (props as Record<string, unknown>)['data-block'] === 'true' ||
        Boolean(match) ||
        text.includes('\n') ||
        Boolean(node?.position && node.position.start.line !== node.position.end.line);
      if (isBlock) return <CodeBlock language={match?.[1] ?? null} code={text} compact={compact} />;
      // Agents usually write a dev server's address as inline code; keep it one click away.
      const content = interactiveLinks && isLoopbackUrl(text) ? <LocalFileAnchor href={text}>{children}</LocalFileAnchor> : children;
      return (
        <code
          className={
            compact
              ? 'mx-0.5 rounded-sm bg-muted px-1 py-0.5 font-mono text-xs'
              : 'mx-0.5 rounded-sm bg-surface px-1 py-0.5 font-mono text-xs text-foreground'
          }
        >
          {content}
        </code>
      );
    },
  };
}

function buildInlineComponents(interactiveLinks: boolean): Components {
  const decorate = createDecorator(interactiveLinks);
  return {
    span: ({ children, className, title, ...rest }) => {
      const dataAttrs = Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith('data-')));
      return (
        <span className={className} title={title} {...dataAttrs}>
          {decorate(children)}
        </span>
      );
    },
    strong: ({ children, className }) => <strong className={className || 'font-semibold'}>{decorate(children)}</strong>,
    em: ({ children }) => <em className="italic">{decorate(children)}</em>,
    del: ({ children }) => <del className="line-through opacity-75">{decorate(children)}</del>,
    a: createLinkComponent(interactiveLinks),
    code: ({ children }) => (
      <code className="mx-0.5 rounded-sm bg-muted px-1 py-0.5 font-mono text-xs">
        {String(children ?? '')
          .replace(/\n$/, '')
          .replace(/\r?\n+/g, ' ')}
      </code>
    ),
  };
}

const COMP_BLOCK = [
  buildBlockComponents(false, true),
  buildBlockComponents(false, false),
  buildBlockComponents(true, true),
  buildBlockComponents(true, false),
] as const;
const COMP_INLINE = [buildInlineComponents(true), buildInlineComponents(false)] as const;

interface AstLike {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: AstLike[];
}

const SOFT_BREAK_PARENTS = new Set(['paragraph', 'heading', 'emphasis', 'strong', 'delete', 'link', 'tableCell']);
function remarkSoftBreaks() {
  const walk = (node: AstLike): void => {
    if (node.type === 'list' || node.type === 'listItem' || !Array.isArray(node.children) || !node.children.length) return;
    const expand = SOFT_BREAK_PARENTS.has(node.type);
    const next: AstLike[] = [];
    let mutated = false;
    for (const child of node.children) {
      if (expand && child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
        mutated = true;
        const segs = child.value.split(/\r?\n/);
        segs.forEach((seg, i) => {
          if (seg) next.push({ type: 'text', value: seg });
          if (i < segs.length - 1) next.push({ type: 'break' });
        });
      } else {
        walk(child);
        next.push(child);
      }
    }
    if (mutated) node.children = next;
  };
  return (tree: AstLike) => walk(tree);
}

type RemarkPlugins = NonNullable<StreamdownProps['remarkPlugins']>;
const defaultRemarkList: RemarkPlugins = Object.values(defaultRemarkPlugins) as RemarkPlugins;
const remarkWithBreaks: RemarkPlugins = [...defaultRemarkList, remarkSoftBreaks] as RemarkPlugins;
const IMAGE_FILE_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i;
const textOf = (node: AstLike): string => (node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join(''));

function createRehypeLocalRefs(imageLinks: boolean) {
  const walk = (node: AstLike): void => {
    if (node.type === 'element' && node.properties) {
      const href = node.properties.href;
      if (node.tagName === 'a' && typeof href === 'string') {
        const local = parseLocalFileLink(href);
        if (local && imageLinks && IMAGE_FILE_RE.test(local.path)) {
          node.tagName = 'img';
          node.properties = { src: LOCAL_IMAGE_PLACEHOLDER, dataLocalSrc: local.path, alt: textOf(node).trim() };
          node.children = [];
          return;
        }
        // `harden` blocks file: and bare relative links and rewrites `./a` to `/a`: carry the original past it.
        if ((local && /^file:/i.test(href)) || isRelativeFileHref(href)) {
          node.properties.dataLocalHref = href;
          node.properties.href = '#local-file';
        }
      } else if (node.tagName === 'img' && typeof node.properties.src === 'string') {
        const local = parseLocalFileLink(node.properties.src);
        if (local) {
          node.properties.dataLocalSrc = local.path;
          node.properties.src = LOCAL_IMAGE_PLACEHOLDER;
        }
      }
    }
    node.children?.forEach(walk);
  };
  return () => (tree: AstLike) => walk(tree);
}

const INLINE_DROP = new Set(['hr', 'select', 'textarea', 'iframe', 'video', 'audio', 'object', 'embed', 'script', 'style']);
const INLINE_UNWRAP = new Set(['pre', 'thead', 'tbody', 'tfoot']);
const INLINE_PASS = new Set(['span', 'strong', 'em', 'del', 'sub', 'sup', 'mark', 'kbd', 'small', 'code']);
const HEADING_INLINE: [string, string[]] = ['strong', ['font-semibold', 'mr-1', 'last:mr-0']];
const INLINE_MAP: Record<string, [string, string[]]> = {
  b: ['strong', []],
  i: ['em', []],
  s: ['del', []],
  h1: HEADING_INLINE,
  h2: HEADING_INLINE,
  h3: HEADING_INLINE,
  h4: HEADING_INLINE,
  h5: HEADING_INLINE,
  h6: HEADING_INLINE,
  p: ['span', ['mr-1', 'last:mr-0']],
  li: ['span', ['inline', "before:content-['·_']", 'first:before:content-none', 'mr-1', 'last:mr-0']],
  blockquote: ['span', ['italic', 'opacity-85', 'mr-1', 'last:mr-0']],
  th: ['strong', ['font-semibold', 'mr-1.5', 'last:mr-0']],
  td: ['span', ['inline', 'mr-1.5', 'last:mr-0']],
  tr: ['span', ['inline', "before:content-['|_']", 'first:before:content-none', 'mr-1.5', 'last:mr-0']],
};

function createRehypeInlinePhrasing(interactiveLinks: boolean) {
  const transform = (node: AstLike): AstLike[] => {
    if (node.type === 'text') {
      const collapsed = (typeof node.value === 'string' ? node.value : '').replace(/\r?\n+/g, ' ');
      return collapsed ? [{ type: 'text', value: collapsed }] : [];
    }
    if (node.type !== 'element') return [];
    const tag = (node.tagName ?? '').toLowerCase();
    const props = node.properties ?? {};
    if (tag === 'input') {
      if (props.type !== 'checkbox') return [];
      const checked = Boolean(props.checked);
      return [
        {
          type: 'element',
          tagName: 'span',
          properties: { className: ['mr-1', 'opacity-70'], dataInlineCheckbox: checked ? 'checked' : 'unchecked' },
          children: [{ type: 'text', value: checked ? '☑' : '☐' }],
        },
      ];
    }
    if (tag === 'br') return [{ type: 'text', value: ' ' }];
    if (tag === 'img') {
      const alt = typeof props.alt === 'string' ? props.alt.trim() : '';
      return alt ? [{ type: 'text', value: alt }] : [];
    }
    if (INLINE_DROP.has(tag)) return [];
    const children = (node.children ?? []).flatMap(transform);
    if (tag === 'a') {
      if (interactiveLinks)
        return [
          {
            type: 'element',
            tagName: 'a',
            properties: { href: props.href, ...(typeof props.dataLocalHref === 'string' ? { dataLocalHref: props.dataLocalHref } : {}) },
            children,
          },
        ];
      const local = parseLocalFileLink(
        typeof props.dataLocalHref === 'string' ? props.dataLocalHref : typeof props.href === 'string' ? props.href : undefined,
      );
      return [
        {
          type: 'element',
          tagName: 'span',
          properties: {
            className: ['text-info-subtle-foreground', 'underline', 'decoration-info/40', 'underline-offset-2'],
            ...(local ? { title: formatLocalFileTitle(local) } : {}),
          },
          children,
        },
      ];
    }
    if (INLINE_UNWRAP.has(tag)) return children;
    if (INLINE_MAP[tag]) {
      const [tagName, className] = INLINE_MAP[tag]!;
      return [{ type: 'element', tagName, properties: className.length ? { className } : {}, children }];
    }
    if (INLINE_PASS.has(tag)) return [{ type: 'element', tagName: tag, properties: {}, children }];
    return children.length > 0 ? [{ type: 'element', tagName: 'span', properties: { className: ['inline'] }, children }] : [];
  };
  return () => (tree: AstLike) => {
    if (Array.isArray(tree.children)) tree.children = tree.children.flatMap(transform);
  };
}

type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>;
const buildRehypePlugins = (imageLinks: boolean): RehypePlugins => {
  const [sanitizePlugin, baseSchema] = defaultRehypePlugins.sanitize as [unknown, Record<string, unknown>];
  const protocols = (baseSchema.protocols ?? {}) as Record<string, string[]>;
  const schema = {
    ...baseSchema,
    protocols: { ...protocols, href: [...(protocols.href ?? []), 'file'], src: [...(protocols.src ?? ['http', 'https']), 'file'] },
  };
  return [
    defaultRehypePlugins.raw,
    [sanitizePlugin, schema],
    defaultRehypePlugins.undoubleClobberPrefix,
    createRehypeLocalRefs(imageLinks),
    defaultRehypePlugins.harden,
  ] as RehypePlugins;
};
const rehypePlugins = buildRehypePlugins(true);
const inlineBaseRehype = buildRehypePlugins(false);
const inlineInteractiveRehype: RehypePlugins = [...inlineBaseRehype, createRehypeInlinePhrasing(true)] as RehypePlugins;
const inlineStaticRehype: RehypePlugins = [...inlineBaseRehype, createRehypeInlinePhrasing(false)] as RehypePlugins;

export const MarkdownContent = memo(function MarkdownContent({
  content,
  streaming = false,
  compact = false,
  inline = false,
  preserveLineBreaks = false,
  interactiveLinks = true,
  className = '',
}: {
  content: string;
  streaming?: boolean;
  compact?: boolean;
  inline?: boolean;
  preserveLineBreaks?: boolean;
  interactiveLinks?: boolean;
  className?: string;
}) {
  const components = inline ? COMP_INLINE[interactiveLinks ? 0 : 1] : COMP_BLOCK[(compact ? 2 : 0) + (interactiveLinks ? 0 : 1)];

  if (inline) {
    return (
      <span data-testid="swarm-markdown" className={`swarm-markdown swarm-markdown-inline break-words ${className}`}>
        <Block
          content={content}
          shouldParseIncompleteMarkdown={streaming}
          shouldNormalizeHtmlIndentation={false}
          index={0}
          isIncomplete={false}
          components={components}
          remarkPlugins={defaultRemarkList}
          rehypePlugins={interactiveLinks ? inlineInteractiveRehype : inlineStaticRehype}
        />
      </span>
    );
  }

  return (
    <div data-testid="swarm-markdown" className={`swarm-markdown ${compact ? '' : 'text-sm text-foreground'} break-words ${className}`}>
      <Streamdown
        mode={streaming ? 'streaming' : 'static'}
        isAnimating={streaming}
        parseIncompleteMarkdown={streaming}
        controls={false}
        linkSafety={{ enabled: false }}
        className={compact ? 'space-y-1.5' : undefined}
        components={components}
        remarkPlugins={preserveLineBreaks ? remarkWithBreaks : undefined}
        rehypePlugins={rehypePlugins}
      >
        {content}
      </Streamdown>
    </div>
  );
});
