import * as React from 'react';
import { Dialog as DialogP, DropdownMenu as MenuP, Popover as PopoverP, Tooltip as TooltipP } from 'radix-ui';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

const FADE_ANIM = 'data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0';
const ZOOM_ANIM = `${FADE_ANIM} data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95`;
const CLOSE_CLS =
  'absolute top-3.5 right-3.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none';

const CloseIconBtn = ({ slot }: { slot: string }) => (
  <DialogP.Close data-slot={slot} className={CLOSE_CLS}>
    <X className="size-4" />
    <span className="sr-only">关闭</span>
  </DialogP.Close>
);

export const Dialog = (props: React.ComponentProps<typeof DialogP.Root>) => <DialogP.Root data-slot="dialog" {...props} />;
export const DialogTrigger = (props: React.ComponentProps<typeof DialogP.Trigger>) => (
  <DialogP.Trigger data-slot="dialog-trigger" {...props} />
);
const DialogOverlay = ({ className, ...props }: React.ComponentProps<typeof DialogP.Overlay>) => (
  <DialogP.Overlay
    data-slot="dialog-overlay"
    className={cn('fixed inset-0 z-50 bg-foreground/25 backdrop-blur-[2px]', FADE_ANIM, className)}
    {...props}
  />
);

export type DialogContentProps = React.ComponentProps<typeof DialogP.Content> & { showCloseButton?: boolean };
export const DialogContent = ({ className, children, showCloseButton = true, ...props }: DialogContentProps) => (
  <DialogP.Portal>
    <DialogOverlay />
    <DialogP.Content
      data-slot="dialog-content"
      className={cn(
        'fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl border border-border bg-popover p-5 text-popover-foreground shadow-xl outline-none duration-150 sm:max-w-lg',
        ZOOM_ANIM,
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && <CloseIconBtn slot="dialog-close" />}
    </DialogP.Content>
  </DialogP.Portal>
);
export const DialogHeader = ({ className, ...props }: React.ComponentProps<'div'>) => (
  <div data-slot="dialog-header" className={cn('flex flex-col gap-1 text-left', className)} {...props} />
);
export const DialogFooter = ({ className, ...props }: React.ComponentProps<'div'>) => (
  <div data-slot="dialog-footer" className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)} {...props} />
);
export const DialogTitle = ({ className, ...props }: React.ComponentProps<typeof DialogP.Title>) => (
  <DialogP.Title
    data-slot="dialog-title"
    className={cn('text-base font-semibold leading-snug tracking-tight text-foreground', className)}
    {...props}
  />
);
export const DialogDescription = ({ className, ...props }: React.ComponentProps<typeof DialogP.Description>) => (
  <DialogP.Description
    data-slot="dialog-description"
    className={cn('text-xs leading-relaxed text-muted-foreground', className)}
    {...props}
  />
);

export const Sheet = (props: React.ComponentProps<typeof DialogP.Root>) => <DialogP.Root data-slot="sheet" {...props} />;
export const SheetTrigger = (props: React.ComponentProps<typeof DialogP.Trigger>) => (
  <DialogP.Trigger data-slot="sheet-trigger" {...props} />
);
export const SheetClose = (props: React.ComponentProps<typeof DialogP.Close>) => <DialogP.Close data-slot="sheet-close" {...props} />;

const SIDE_CLS = {
  right:
    'inset-y-0 right-0 h-full w-full max-w-md border-l border-border data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right',
  left: 'inset-y-0 left-0 h-full w-full max-w-sm border-r border-border data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left',
  top: 'inset-x-0 top-0 h-auto border-b border-border data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top',
  bottom: 'inset-x-0 bottom-0 h-auto border-t border-border data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom',
} as const;

export type SheetContentProps = React.ComponentProps<typeof DialogP.Content> & { side?: keyof typeof SIDE_CLS; showCloseButton?: boolean };
export const SheetContent = ({ className, children, side = 'right', showCloseButton = true, ...props }: SheetContentProps) => (
  <DialogP.Portal>
    <DialogP.Overlay data-slot="sheet-overlay" className={cn('fixed inset-0 z-50 bg-foreground/20 backdrop-blur-[1px]', FADE_ANIM)} />
    <DialogP.Content
      data-slot="sheet-content"
      data-side={side}
      className={cn(
        'fixed z-50 flex flex-col bg-background text-foreground shadow-xl outline-none transition ease-in-out data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-150 data-[state=open]:duration-200',
        SIDE_CLS[side],
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && <CloseIconBtn slot="sheet-close" />}
    </DialogP.Content>
  </DialogP.Portal>
);
export const SheetHeader = ({ className, ...props }: React.ComponentProps<'div'>) => (
  <div data-slot="sheet-header" className={cn('flex flex-col gap-1 border-b border-border px-5 py-4', className)} {...props} />
);
export const SheetFooter = ({ className, ...props }: React.ComponentProps<'div'>) => (
  <div
    data-slot="sheet-footer"
    className={cn('mt-auto flex items-center justify-end gap-2 border-t border-border px-5 py-3', className)}
    {...props}
  />
);
export const SheetTitle = ({ className, ...props }: React.ComponentProps<typeof DialogP.Title>) => (
  <DialogP.Title data-slot="sheet-title" className={cn('text-sm font-semibold text-foreground', className)} {...props} />
);
export const SheetDescription = ({ className, ...props }: React.ComponentProps<typeof DialogP.Description>) => (
  <DialogP.Description data-slot="sheet-description" className={cn('text-xs text-muted-foreground', className)} {...props} />
);

// Radix opens menus on pointerdown only. Chromium suppresses pointerdown when it believes another mouse button
// (e.g. a stuck side button, buttons=8) is still held, so a real left click then produces only mouse/click events.
// The trigger falls back to toggling on a mouse click that arrived without a pointerdown.
const MenuOpenCtx = React.createContext<{ open: boolean; setOpen: (open: boolean) => void } | null>(null);

export const DropdownMenu = ({ open: openProp, defaultOpen, onOpenChange, ...props }: React.ComponentProps<typeof MenuP.Root>) => {
  const [innerOpen, setInnerOpen] = React.useState(defaultOpen ?? false);
  const open = openProp ?? innerOpen;
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (openProp === undefined) setInnerOpen(next);
      onOpenChange?.(next);
    },
    [openProp, onOpenChange],
  );
  const ctx = React.useMemo(() => ({ open, setOpen }), [open, setOpen]);
  return (
    <MenuOpenCtx.Provider value={ctx}>
      <MenuP.Root data-slot="dropdown-menu" open={open} onOpenChange={setOpen} {...props} />
    </MenuOpenCtx.Provider>
  );
};
export const DropdownMenuTrigger = ({ onPointerDown, onClick, ...props }: React.ComponentProps<typeof MenuP.Trigger>) => {
  const ctx = React.useContext(MenuOpenCtx);
  const pointerDownSeen = React.useRef(false);
  return (
    <MenuP.Trigger
      data-slot="dropdown-menu-trigger"
      onPointerDown={(e) => {
        pointerDownSeen.current = true;
        onPointerDown?.(e);
      }}
      onClick={(e) => {
        onClick?.(e);
        const missedPointerDown = !pointerDownSeen.current;
        pointerDownSeen.current = false;
        // detail === 0 means keyboard activation, which Radix already handles via keydown.
        if (missedPointerDown && e.detail > 0 && !e.defaultPrevented && !props.disabled && ctx) ctx.setOpen(!ctx.open);
      }}
      {...props}
    />
  );
};
export const DropdownMenuContent = ({ className, sideOffset = 6, ...props }: React.ComponentProps<typeof MenuP.Content>) => (
  <MenuP.Portal>
    <MenuP.Content
      data-slot="dropdown-menu-content"
      sideOffset={sideOffset}
      className={cn(
        'z-50 min-w-40 overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none',
        ZOOM_ANIM,
        className,
      )}
      {...props}
    />
  </MenuP.Portal>
);
export type DropdownMenuItemProps = React.ComponentProps<typeof MenuP.Item> & { inset?: boolean; variant?: 'default' | 'destructive' };
export const DropdownMenuItem = ({ className, inset, variant = 'default', ...props }: DropdownMenuItemProps) => (
  <MenuP.Item
    data-slot="dropdown-menu-item"
    data-inset={inset}
    data-variant={variant}
    className={cn(
      'relative flex cursor-pointer select-none items-center gap-2 rounded-md px-2 py-1.5 text-ui outline-none transition-colors focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive-subtle data-[variant=destructive]:focus:text-destructive [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0',
      className,
    )}
    {...props}
  />
);
export const DropdownMenuSeparator = ({ className, ...props }: React.ComponentProps<typeof MenuP.Separator>) => (
  <MenuP.Separator data-slot="dropdown-menu-separator" className={cn('-mx-1 my-1 h-px bg-border', className)} {...props} />
);
export const DropdownMenuShortcut = ({ className, ...props }: React.ComponentProps<'span'>) => (
  <span data-slot="dropdown-menu-shortcut" className={cn('ml-auto text-2xs tracking-wide text-muted-foreground', className)} {...props} />
);

export const Popover = (props: React.ComponentProps<typeof PopoverP.Root>) => <PopoverP.Root data-slot="popover" {...props} />;
export const PopoverTrigger = (props: React.ComponentProps<typeof PopoverP.Trigger>) => (
  <PopoverP.Trigger data-slot="popover-trigger" {...props} />
);
export const PopoverContent = ({
  className,
  align = 'center',
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof PopoverP.Content>) => (
  <PopoverP.Portal>
    <PopoverP.Content
      data-slot="popover-content"
      align={align}
      sideOffset={sideOffset}
      className={cn(
        'z-50 w-72 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg outline-none',
        ZOOM_ANIM,
        className,
      )}
      {...props}
    />
  </PopoverP.Portal>
);

export const TooltipProvider = ({ delayDuration = 250, ...props }: React.ComponentProps<typeof TooltipP.Provider>) => (
  <TooltipP.Provider data-slot="tooltip-provider" delayDuration={delayDuration} {...props} />
);
export const Tooltip = (props: React.ComponentProps<typeof TooltipP.Root>) => <TooltipP.Root data-slot="tooltip" {...props} />;
export const TooltipTrigger = (props: React.ComponentProps<typeof TooltipP.Trigger>) => (
  <TooltipP.Trigger data-slot="tooltip-trigger" {...props} />
);
export const TooltipContent = ({ className, sideOffset = 6, children, ...props }: React.ComponentProps<typeof TooltipP.Content>) => (
  <TooltipP.Portal>
    <TooltipP.Content
      data-slot="tooltip-content"
      sideOffset={sideOffset}
      className={cn(
        'z-50 w-fit rounded-md bg-primary px-2.5 py-1 text-2xs font-medium text-primary-foreground shadow-sm',
        ZOOM_ANIM,
        className,
      )}
      {...props}
    >
      {children}
    </TooltipP.Content>
  </TooltipP.Portal>
);
