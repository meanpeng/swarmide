import * as React from 'react';
import { DropdownMenu as P } from 'radix-ui';
import { cn } from '@/lib/utils';

const DropdownMenu = (props: React.ComponentProps<typeof P.Root>) => <P.Root data-slot="dropdown-menu" {...props} />;
const DropdownMenuTrigger = (props: React.ComponentProps<typeof P.Trigger>) => <P.Trigger data-slot="dropdown-menu-trigger" {...props} />;
const DropdownMenuContent = ({ className, sideOffset = 6, ...props }: React.ComponentProps<typeof P.Content>) => (
  <P.Portal>
    <P.Content
      data-slot="dropdown-menu-content"
      sideOffset={sideOffset}
      className={cn('z-50 min-w-40 overflow-hidden rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95', className)}
      {...props}
    />
  </P.Portal>
);

export type DropdownMenuItemProps = React.ComponentProps<typeof P.Item> & { inset?: boolean; variant?: 'default' | 'destructive' };
const DropdownMenuItem = ({ className, inset, variant = 'default', ...props }: DropdownMenuItemProps) => (
  <P.Item
    data-slot="dropdown-menu-item"
    data-inset={inset}
    data-variant={variant}
    className={cn("relative flex cursor-pointer select-none items-center gap-2 rounded-md px-2 py-1.5 text-ui outline-none transition-colors focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0", className)}
    {...props}
  />
);
const DropdownMenuSeparator = ({ className, ...props }: React.ComponentProps<typeof P.Separator>) => (
  <P.Separator data-slot="dropdown-menu-separator" className={cn('-mx-1 my-1 h-px bg-border', className)} {...props} />
);
const DropdownMenuShortcut = ({ className, ...props }: React.ComponentProps<'span'>) => (
  <span data-slot="dropdown-menu-shortcut" className={cn('ml-auto text-2xs tracking-wide text-muted-foreground', className)} {...props} />
);

export { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut };
