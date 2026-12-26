/** Tooltip: a single `TooltipProvider` owns the shared open/close delays and
 *  the "skip the delay when one just closed" grouping, and each `Tooltip`
 *  contributes a trigger plus its popup. The popup is positioned by Base UI
 *  and animated from the trigger's edge, so a tooltip reads as belonging to
 *  the control it describes rather than appearing from nowhere. */

'use client';

import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import { motion, useMotionValue } from 'framer-motion';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { fontWeights } from '@/lib/font-weight';
import { motionStyle } from '@/lib/local/motion-style';
import { useShape } from '@/lib/shape-context';
import { useSize } from '@/lib/size-context';
import { delayMs, spring } from '@/lib/springs';
import { useMotionTier } from '@/lib/use-motion-tier';
import { cn } from '@/lib/utils';

// ---------------------------------------------------------------------------
// Portal container context
// ---------------------------------------------------------------------------

const TooltipPortalContainerContext = createContext<HTMLElement | null>(null);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

// Tracks whether an app-level <TooltipProvider> is above us. Each Tooltip
// only wraps itself in a local primitive Provider when there isn't one —
// a per-instance Provider would defeat cross-tooltip skip-delay grouping
// (moving between adjacent tooltips would re-wait the full delay).
const TooltipGroupContext = createContext(false);

interface TooltipProviderProps {
  children: ReactNode;
  /** Hover delay before tooltips open, in ms. Defaults to `delayMs.tooltip`. */
  delayDuration?: number;
  /** After a tooltip closes, adjacent tooltips opened within this window
   *  skip the hover delay, in ms. Defaults to `delayMs.tooltipGroup`. */
  skipDelayDuration?: number;
}

/** Groups descendant Tooltips so that once one opens, moving to an adjacent
 *  trigger shows its tooltip instantly instead of re-waiting the full delay.
 *  Wrap once at the app (or section) level; bare Tooltips still work without
 *  it via a per-instance fallback. */
function TooltipProvider({
  children,
  delayDuration = delayMs.tooltip,
  skipDelayDuration = delayMs.tooltipGroup,
}: TooltipProviderProps) {
  return (
    <TooltipGroupContext.Provider value={true}>
      <TooltipPrimitive.Provider delay={delayDuration} timeout={skipDelayDuration}>
        {children}
      </TooltipPrimitive.Provider>
    </TooltipGroupContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type TooltipSide = 'top' | 'right' | 'bottom' | 'left';

interface TooltipProps {
  content: ReactNode;
  children: React.ReactElement;
  side?: TooltipSide;
  sideOffset?: number;
  /** Hover delay before this tooltip opens, in ms. Defaults to
   *  `delayMs.tooltip`, or to the ambient TooltipProvider's delayDuration
   *  when one is present. */
  delayDuration?: number;
  className?: string;
  /** Informational-only tooltips close on leaving the trigger and never intercept adjacent controls. */
  nonInteractive?: boolean | undefined;
  disabled?: boolean | undefined;
  /** Additional accessible information while preserving the trigger name. */
  description?: string | undefined;
  /** When true, forces the tooltip open. When false, forces it closed. When undefined, uses default hover/focus behavior. */
  forceOpen?: boolean | undefined;
  /** Follow the cursor along one axis while hovering the trigger — for tall
   *  or wide triggers (the Sidebar rail) where a centered tooltip sits far
   *  from the pointer. The other axis stays anchored by `side`. */
  followCursor?: 'x' | 'y';
  /** Called when the tooltip's internal open state changes (before forceOpen is applied). */
  onOpenChange?: (open: boolean) => void;
}

// ---------------------------------------------------------------------------
// Animation helpers
// ---------------------------------------------------------------------------

function getSlideOffset(side: TooltipSide) {
  switch (side) {
    case 'top':
      return { y: 4 };
    case 'bottom':
      return { y: -4 };
    case 'left':
      return { x: 4 };
    case 'right':
      return { x: -4 };
  }
}

// ---------------------------------------------------------------------------
// Tooltip
// ---------------------------------------------------------------------------

function Tooltip({
  content,
  children,
  side = 'top',
  sideOffset = 8,
  delayDuration,
  className,
  nonInteractive,
  disabled,
  description,
  forceOpen,
  onOpenChange: onOpenChangeProp,
  followCursor,
}: TooltipProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = forceOpen !== undefined ? forceOpen : internalOpen;
  const shape = useShape();
  const sizeClasses = useSize();
  const arrive = useMotionTier(spring.fast);
  const leave = useMotionTier(spring.fast.exit);
  const portalContainer = useContext(TooltipPortalContainerContext);
  const hasAmbientProvider = useContext(TooltipGroupContext);

  const slideOffset = getSlideOffset(side);

  // Cursor-follow offset from the trigger's center, driven as a motion value
  // so per-move updates skip React re-renders.
  const followOffset = useMotionValue(0);
  // A force-opened follow-cursor tooltip has no cursor to follow — it rests
  // centered on the trigger until a real pointer takes over.
  useEffect(() => {
    if (forceOpen && followCursor) followOffset.set(0);
  }, [forceOpen, followCursor, followOffset]);
  const handleFollowMove = (event: React.PointerEvent) => {
    if (!followCursor) return;
    const rect = event.currentTarget.getBoundingClientRect();
    followOffset.set(
      followCursor === 'y'
        ? event.clientY - (rect.top + rect.height / 2)
        : event.clientX - (rect.left + rect.width / 2),
    );
  };

  const tooltip = (
    <TooltipPrimitive.Root
      open={open}
      disabled={disabled}
      disableHoverablePopup={nonInteractive}
      onOpenChange={(v) => {
        setInternalOpen(v);
        onOpenChangeProp?.(v);
      }}
    >
      {/* An explicit delayDuration overrides the ambient provider's delay;
          left undefined, the trigger inherits it from the provider. */}
      <TooltipPrimitive.Trigger
        render={children}
        {...(description && !disabled ? { 'aria-description': description } : {})}
        delay={delayDuration}
        onPointerMove={followCursor ? handleFollowMove : undefined}
      />
      <TooltipPrimitive.Portal container={portalContainer ?? undefined}>
        <TooltipPrimitive.Positioner
          side={side}
          sideOffset={sideOffset}
          className={cn('z-50', nonInteractive && 'pointer-events-none')}
        >
          <TooltipPrimitive.Popup
            {...(nonInteractive ? { role: 'tooltip', 'aria-hidden': !open || disabled } : {})}
            render={(props, state) => {
              const exiting = state.transitionStatus === 'ending';
              const contentChildren = content;
              const {
                style: baseStyle,
                // motion.div has incompatible drag/animation event signatures —
                // strip the React-DOM versions so they don't fight motion's own.
                onDrag: _onDrag,
                onDragStart: _onDragStart,
                onDragEnd: _onDragEnd,
                onAnimationStart: _onAnimationStart,
                onAnimationEnd: _onAnimationEnd,
                onAnimationIteration: _onAnimationIteration,
                ...rest
              } = props as React.HTMLAttributes<HTMLDivElement>;
              return (
                // Outer wrapper carries Base UI's popup props plus the
                // cursor-follow motion value; the inner box keeps the
                // enter/exit slide so the two transforms don't fight.
                <motion.div
                  {...rest}
                  style={{
                    ...motionStyle(baseStyle),
                    ...(followCursor === 'y'
                      ? { y: followOffset }
                      : followCursor === 'x'
                        ? { x: followOffset }
                        : {}),
                  }}
                >
                  <motion.div
                    className={cn(
                      // Trim recenters the label; the padding bump only applies
                      // where text-box is supported, keeping the same overall
                      // height (~26px) as untrimmed browsers.
                      'bg-foreground px-2 py-1 text-background',
                      sizeClasses.caption,
                      '[text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both]:py-2',
                      shape.bg,
                      className,
                    )}
                    style={{ fontVariationSettings: fontWeights.medium }}
                    initial={{ opacity: 0, ...slideOffset }}
                    animate={exiting ? { opacity: 0, ...slideOffset } : { opacity: 1, x: 0, y: 0 }}
                    transition={exiting ? leave : arrive}
                  >
                    {contentChildren}
                  </motion.div>
                </motion.div>
              );
            }}
          />
        </TooltipPrimitive.Positioner>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );

  // Fallback: without an ambient TooltipProvider, give this instance its own
  // so a bare <Tooltip> keeps the project's default delay. Grouped skip-delay
  // needs the shared app-level TooltipProvider.
  if (hasAmbientProvider) return tooltip;

  return (
    <TooltipPrimitive.Provider delay={delayDuration ?? delayMs.tooltip}>
      {tooltip}
    </TooltipPrimitive.Provider>
  );
}

export { Tooltip, TooltipProvider };
