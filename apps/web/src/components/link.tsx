import type { LinkLike } from '@dn/ui'
import { Link } from '@tanstack/react-router'

/** Adapter so router-agnostic editorial components get client-side navigation. */
export const RouterLink: LinkLike = ({ to, ...props }) => {
  // The router takes the hash separately; left in `to`, it would become part of the path.
  const [path, hash] = to.split('#')
  return <Link to={path} hash={hash} {...props} />
}
