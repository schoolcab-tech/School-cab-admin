import type { ReactNode } from "react"
import { Link } from "react-router-dom"

import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

type Tone = "default" | "success" | "warning" | "destructive"

interface StatsCardProps {
  title: string
  value: ReactNode
  /** One short line under the number. */
  note?: ReactNode
  /** Colours the note. Use it only when the note is good or bad news. */
  tone?: Tone
  /** Where the card leads when clicked. */
  to?: string
  loading?: boolean
}

const NOTE_TONES: Record<Tone, string> = {
  default: "text-muted-foreground",
  success: "text-success",
  warning: "text-warning",
  destructive: "text-destructive",
}

/** The number card used across the panel: a label, one number and one short note. */
export function StatsCard({ title, value, note, tone = "default", to, loading }: StatsCardProps) {
  const className = "block rounded-lg border bg-card px-4 py-3.5 shadow-card"
  const body = (
    <>
      <p className="text-[13px] font-medium text-muted-foreground">{title}</p>
      {loading ? (
        <Skeleton className="mt-1.5 h-7 w-16" />
      ) : (
        <p className="mt-0.5 text-[26px] font-semibold leading-9 tabular-nums">{value}</p>
      )}
      {note && <p className={cn("text-[13px]", loading ? "text-muted-foreground" : NOTE_TONES[tone])}>{note}</p>}
    </>
  )

  if (!to) return <div className={className}>{body}</div>
  return (
    <Link
      to={to}
      className={cn(
        className,
        "outline-none transition-colors hover:border-primary/40 focus-visible:ring-2 focus-visible:ring-ring"
      )}
    >
      {body}
    </Link>
  )
}
