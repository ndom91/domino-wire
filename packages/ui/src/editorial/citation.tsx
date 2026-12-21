import { splitCitations } from '@dn/domain'
import type { StoryContextItem } from '@dn/schemas'
import { Fragment } from 'react'
import { cx } from '../cx.ts'
import { Tooltip } from '../primitives/overlay.tsx'
import { annotateText, ContextTerm } from './context-term.tsx'
import { DefaultLink, type LinkLike } from './link.tsx'

export interface CitedSource {
  outlet: string
  /** Where the marker leads: a row on this page (#…), a Story's report (/…) or the article. */
  href: string
}

/** Superscript `[n]` linking to a source. Orange text on canvas; inherits colour on a coloured hero. */
function CitationMarker({
  n,
  source,
  inherit = false,
  Link,
}: {
  n: number
  source?: CitedSource
  inherit?: boolean
  Link: LinkLike
}) {
  const className = cx(
    'px-px align-[0.5em] text-[0.62em] font-extrabold hover:underline',
    inherit ? 'text-inherit' : 'text-accent-text',
  )
  if (!source) return <span className={className}>[{n}]</span>
  const label = `Source ${n}: ${source.outlet}`
  const props = {
    'aria-label': label,
    // The marker is ~9px; the invisible ::before widens the hit area without moving text.
    className: cx(
      className,
      'relative before:absolute before:left-1/2 before:top-1/2 before:min-h-tap before:min-w-tap before:-translate-x-1/2 before:-translate-y-1/2',
    ),
    children: `[${n}]`,
  }
  const external = /^https?:/.test(source.href)
  return (
    <Tooltip content={label}>
      {source.href.startsWith('/') ? (
        <Link to={source.href} {...props} />
      ) : (
        <a
          href={source.href}
          {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          {...props}
        />
      )}
    </Tooltip>
  )
}

/**
 * Summary text with `[n]` citation markers and, optionally, context popovers on the first
 * occurrence of each anchor.
 */
export function SummaryText({
  text,
  sources,
  context = [],
  inherit = false,
  Link = DefaultLink,
}: {
  text: string
  sources: Map<number, CitedSource>
  context?: StoryContextItem[]
  inherit?: boolean
  Link?: LinkLike
}) {
  let remaining = context
  // A no-break space keeps each marker on the word it cites, so it never starts a line or column.
  // A word joiner does the same between adjacent markers, which may otherwise break at "][".
  const glued = text.replace(/\s+(?=\[\d+\])/g, '\u00a0').replace(/\](?=\[\d+\])/g, ']\u2060')
  return (
    <>
      {splitCitations(glued).map((part, i) => {
        if ('citation' in part) {
          return (
            <CitationMarker
              // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and never reorder
              key={i}
              n={part.citation}
              source={sources.get(part.citation)}
              inherit={inherit}
              Link={Link}
            />
          )
        }
        const annotated = annotateText(part.text, remaining)
        const used = new Set(annotated.flatMap((p) => ('item' in p ? [p.item.id] : [])))
        remaining = remaining.filter((c) => !used.has(c.id))
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional and never reorder
          <Fragment key={i}>
            {annotated.map((p) =>
              'item' in p ? (
                <ContextTerm key={p.item.id} item={p.item} inherit={inherit}>
                  {p.text}
                </ContextTerm>
              ) : (
                p.text
              ),
            )}
          </Fragment>
        )
      })}
    </>
  )
}
