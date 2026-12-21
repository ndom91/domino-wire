import { Button, Notice } from '@dn/ui'

/**
 * Loads a list's next page. A failure keeps the list as it is and says so here, where the
 * reader is looking; the same button then retries.
 */
export function LoadMore({
  list,
  children,
}: {
  /** The infinite query behind the list. */
  list: {
    hasNextPage: boolean
    isFetchingNextPage: boolean
    isFetchNextPageError: boolean
    fetchNextPage: () => unknown
  }
  /** Button label, e.g. "Show older stories". */
  children: string
}) {
  if (!list.hasNextPage) return null
  const failed = list.isFetchNextPageError && !list.isFetchingNextPage
  return (
    <>
      {failed ? (
        <Notice tone="error" title="More stories could not be loaded" className="mb-4">
          Check your connection and try again.
        </Notice>
      ) : null}
      <Button onClick={() => list.fetchNextPage()} loading={list.isFetchingNextPage}>
        {failed ? 'Try again' : children}
      </Button>
    </>
  )
}
