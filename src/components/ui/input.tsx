import * as React from "react"

import { cn } from "@/lib/utils"

// No border, ring or outline, focused or not: the fill is the field, the caret says it has
// the focus. (outline-hidden still draws it in Windows' high contrast mode.)
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-9 w-full min-w-0 rounded-md bg-neutral-900 px-2.5 py-1 text-base transition-colors outline-hidden file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:bg-destructive/15 md:text-sm",
        className
      )}
      {...props}
    />
  )
}

export { Input }
