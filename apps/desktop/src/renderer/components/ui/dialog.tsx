import * as React from 'react';
import { Dialog as P } from 'radix-ui';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

const Dialog = (props: React.ComponentProps<typeof P.Root>) => <P.Root data-slot="dialog" {...props} />;
const DialogTrigger = (props: React.ComponentProps<typeof P.Trigger>) => <P.Trigger data-slot="dialog-trigger" {...props} />;
const DialogClose = (props: React.ComponentProps<typeof P.Close>) => <P.Close data-slot="dialog-close" {...props} />;
const DialogOverlay = ({ className, ...props }: React.ComponentProps<typeof P.Overlay>) => (
  <P.Overlay data-slot="dialog-overlay" className={cn('fixed inset-0 z-50 bg-foreground/25 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0', className)} {...props} />
);

export type DialogContentProps = React.ComponentProps<typeof P.Content> & { showCloseButton?: boolean };
const DialogContent = ({ className, children, showCloseButton = true, ...props }: DialogContentProps) => (
  <P.Portal>
    <DialogOverlay />
    <P.Content
      data-slot="dialog-content"
      className={cn('fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-2xl border border-border bg-popover p-5 text-popover-foreground shadow-xl outline-none duration-150 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 sm:max-w-lg', className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <P.Close data-slot="dialog-close" className="absolute top-3.5 right-3.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none">
          <X className="size-4" /><span className="sr-only">关闭</span>
        </P.Close>
      )}
    </P.Content>
  </P.Portal>
);

const DialogHeader = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="dialog-header" className={cn('flex flex-col gap-1 text-left', className)} {...props} />;
const DialogFooter = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="dialog-footer" className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)} {...props} />;
const DialogTitle = ({ className, ...props }: React.ComponentProps<typeof P.Title>) => <P.Title data-slot="dialog-title" className={cn('text-base font-semibold leading-snug tracking-tight text-foreground', className)} {...props} />;
const DialogDescription = ({ className, ...props }: React.ComponentProps<typeof P.Description>) => <P.Description data-slot="dialog-description" className={cn('text-xs leading-relaxed text-muted-foreground', className)} {...props} />;

export { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogOverlay, DialogTitle, DialogTrigger };
