import type { ComponentProps, ComponentType } from 'react'

/** Router-agnostic link component (TanStack Link on web, plain <a> in Playroom). */
export type LinkLike = ComponentType<Omit<ComponentProps<'a'>, 'href'> & { to: string }>

export const DefaultLink: LinkLike = ({ to, ...props }) => <a href={to} {...props} />
