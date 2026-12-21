import { Button, Notice, Skeleton } from '@dn/ui'

/**
 * In place of content whose query has no data, so a failure never reads as "nothing here". Shows
 * a skeleton while it first loads. After a failure the error stays through retries: a query
 * without data goes back to pending on each one, which would otherwise flash the skeleton.
 */
export function LoadError({
  title,
  query,
  className,
}: {
  title: string
  query: { refetch: () => unknown; isFetching: boolean; errorUpdateCount: number }
  className?: string
}) {
  if (query.errorUpdateCount === 0) return <Skeleton className="h-12 w-full" />
  return (
    <Notice
      tone="error"
      title={title}
      className={className}
      action={
        <Button size="sm" onClick={() => query.refetch()} loading={query.isFetching}>
          Try again
        </Button>
      }
    />
  )
}
