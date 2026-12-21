'use client'

import * as React from 'react'
import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ALPHA_BACKGROUNDS, alphaBackgroundStyle } from '@/lib/alpha/background'
import { useAlphaBackgroundStore } from '@/stores/alpha-background-store'

interface AlphaBackgroundMenuProps {
  /** Which way the list opens. The video bar sits at the bottom of the
   *  screen, so its menu opens upwards; so does the image viewer's. */
  className?: string
}

/**
 * The background switcher shown only for media with an alpha channel.
 *
 * The trigger IS the current background (a small swatch), so the control
 * says what it does without a label and without an icon that has to be
 * learned.
 */
export function AlphaBackgroundMenu({ className }: AlphaBackgroundMenuProps) {
  const { background, customColor, setBackground, setCustomColor } = useAlphaBackgroundStore()
  const [open, setOpen] = React.useState(false)
  const ref = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div
      ref={ref}
      className={cn('relative shrink-0', className)}
      // The player toggles play on any click in its area; this control must
      // never do that.
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        data-testid="alpha-background-button"
        aria-label="Transparency background"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Transparency background"
        className="flex h-7 hover-none:h-11 hover-none:min-w-11 items-center justify-center gap-1 rounded border border-border bg-bg-elevated/90 px-1 text-text-tertiary hover:text-text-primary hover:bg-bg-hover transition-colors"
      >
        <span
          aria-hidden
          className="block h-4 w-4 rounded-sm border border-white/30"
          style={alphaBackgroundStyle(background, customColor)}
        />
      </button>
      {open && (
        <div
          role="menu"
          data-testid="alpha-background-menu"
          className="absolute bottom-full right-0 mb-2 z-50 w-48 rounded-xl border border-white/10 bg-[#2a2a30] shadow-2xl py-1.5"
        >
          <div className="px-3 py-2 text-[11px] text-text-tertiary uppercase tracking-wider font-medium">
            Background
          </div>
          {ALPHA_BACKGROUNDS.filter((o) => o.id !== 'custom').map((option) => (
            <button
              key={option.id}
              type="button"
              role="menuitemradio"
              aria-checked={background === option.id}
              onClick={() => {
                setBackground(option.id)
                setOpen(false)
              }}
              className={cn(
                'flex w-full items-center gap-2 px-3 py-2 hover-none:min-h-11 text-[13px] transition-colors',
                background === option.id
                  ? 'text-text-primary'
                  : 'text-text-secondary hover:bg-white/5',
              )}
            >
              <span
                aria-hidden
                className="block h-4 w-4 rounded-sm border border-white/30"
                style={alphaBackgroundStyle(option.id, customColor)}
              />
              <span className="flex-1 text-left">{option.label}</span>
              {background === option.id && <Check className="h-4 w-4 text-accent" />}
            </button>
          ))}
          {/* A native colour input: free, accessible, and opens the OS
              picker. The label wraps it so the whole row is the target. */}
          <label
            role="menuitemradio"
            aria-checked={background === 'custom'}
            className={cn(
              'flex w-full cursor-pointer items-center gap-2 px-3 py-2 hover-none:min-h-11 text-[13px] transition-colors',
              background === 'custom'
                ? 'text-text-primary'
                : 'text-text-secondary hover:bg-white/5',
            )}
          >
            <input
              type="color"
              value={customColor}
              onChange={(e) => setCustomColor(e.target.value)}
              aria-label="Custom background colour"
              data-testid="alpha-background-custom"
              className="h-4 w-4 cursor-pointer rounded-sm border border-white/30 bg-transparent p-0"
            />
            <span className="flex-1 text-left">Custom colour</span>
            {background === 'custom' && <Check className="h-4 w-4 text-accent" />}
          </label>
        </div>
      )}
    </div>
  )
}
