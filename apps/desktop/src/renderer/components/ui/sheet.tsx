import * as React from 'react';
import { Dialog as P } from 'radix-ui';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

const Sheet = (props: React.ComponentProps<typeof P.Root>) => <P.Root data-slot="sheet" {...props} />;
const SheetTrigger = (props: React.ComponentProps<typeof P.Trigger>) => <P.Trigger data-slot="sheet-trigger" {...props} />;
const SheetClose = (props: React.ComponentProps<typeof P.Close>) => <P.Close data-slot="sheet-close" {...props} />;

export type SheetContentProps = React.ComponentProps<typeof P.Content> & { side?: 'top' | 'right' | 'bottom' | 'left'; showCloseButton?: boolean };
const SIDE_CLS = {
  right: 'inset-y-0 right-0 h-full w-full max-w-md border-l border-border data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right',
  left: 'inset-y-0 left-0 h-full w-full max-w-sm border-r border-border data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left',
  top: 'inset-x-0 top-0 h-auto border-b border-border data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top',
  bottom: 'inset-x-0 bottom-0 h-auto border-t border-border data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom',
} as const;

const SheetContent = ({ className, children, side = 'right', showCloseButton = true, ...props }: SheetContentProps) => (
  <P.Portal>
    <P.Overlay data-slot="sheet-overlay" className="fixed inset-0 z-50 bg-foreground/20 backdrop-blur-[1px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
    <P.Content
      data-slot="sheet-content" data-side={side}
      className={cn('fixed z-50 flex flex-col bg-background text-foreground shadow-xl outline-none transition ease-in-out data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-150 data-[state=open]:duration-200', SIDE_CLS[side], className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <P.Close data-slot="sheet-close" className="absolute top-3.5 right-3.5 inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none">
          <X className="size-4" /><span className="sr-only">关闭</span>
        </P.Close>
      )}
    </P.Content>
  </P.Portal>
);

const SheetHeader = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="sheet-header" className={cn('flex flex-col gap-1 border-b border-border px-5 py-4', className)} {...props} />;
const SheetFooter = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="sheet-footer" className={cn('mt-auto flex items-center justify-end gap-2 border-t border-border px-5 py-3', className)} {...props} />;
const SheetTitle = ({ className, ...props }: React.ComponentProps<typeof P.Title>) => <P.Title data-slot="sheet-title" className={cn('text-sm font-semibold text-foreground', className)} {...props} />;
const SheetDescription = ({ className, ...props }: React.ComponentProps<typeof P.Description>) => <P.Description data-slot="sheet-description" className={cn('text-xs text-muted-foreground', className)} {...props} />;

export { Sheet, SheetTrigger, SheetClose, SheetContent, SheetHeader, SheetFooter, SheetTitle, SheetDescription };
