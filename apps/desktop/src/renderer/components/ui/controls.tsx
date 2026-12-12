import * as React from 'react';
import {
  Collapsible as CollapsibleP,
  Progress as ProgressP,
  Separator as SeparatorP,
  Slot,
  Switch as SwitchP,
  Tabs as TabsP,
} from 'radix-ui';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const FIELD_CLS =
  'flex w-full rounded-md border border-input bg-background px-2.5 text-ui text-foreground transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50';

const divSlot =
  (slot: string, base: string) =>
  ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot={slot} className={cn(base, className)} {...props} />;

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-ui font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 cursor-pointer",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/90',
        destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
        outline: 'border border-border bg-background text-foreground hover:bg-accent hover:text-accent-foreground',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        ghost: 'text-foreground hover:bg-accent hover:text-accent-foreground',
        link: 'text-foreground underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-8 px-3 py-1.5',
        sm: 'h-7 rounded-sm px-2.5 text-xs',
        lg: 'h-9 px-4 text-sm',
        icon: 'size-8',
        'icon-sm': 'size-7 rounded-sm',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export type ButtonProps = React.ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean };
export function Button({ className, variant = 'default', size = 'default', asChild = false, ...props }: ButtonProps) {
  const Comp = asChild ? Slot.Root : 'button';
  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors [&_svg]:pointer-events-none [&_svg]:size-3',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        secondary: 'border-transparent bg-secondary text-secondary-foreground',
        outline: 'border-border bg-background text-foreground',
        muted: 'border-transparent bg-muted text-muted-foreground',
        destructive: 'border-destructive-line bg-destructive-subtle text-destructive-subtle-foreground',
        warning: 'border-warning-line bg-warning-subtle text-warning-subtle-foreground',
        success: 'border-success-line bg-success-subtle text-success-subtle-foreground',
        info: 'border-info-line bg-info-subtle text-info-subtle-foreground',
      },
    },
    defaultVariants: { variant: 'secondary' },
  },
);

export type BadgeProps = React.ComponentProps<'span'> & VariantProps<typeof badgeVariants> & { asChild?: boolean };
export function Badge({ className, variant = 'secondary', asChild = false, ...props }: BadgeProps) {
  const Comp = asChild ? Slot.Root : 'span';
  return <Comp data-slot="badge" data-variant={variant} className={cn(badgeVariants({ variant }), className)} {...props} />;
}

const alertVariants = cva(
  'relative flex w-full items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-ui [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'border-border bg-card text-foreground [&>svg]:text-muted-foreground',
        info: 'border-info-line bg-info-subtle text-foreground [&>svg]:text-info-subtle-foreground',
        warning: 'border-warning-line bg-warning-subtle text-foreground [&>svg]:text-warning-subtle-foreground',
        destructive:
          'border-destructive-line bg-destructive-subtle text-destructive-subtle-foreground [&>svg]:text-destructive-subtle-foreground',
        success: 'border-success-line bg-success-subtle text-foreground [&>svg]:text-success-subtle-foreground',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export type AlertProps = React.ComponentProps<'div'> & VariantProps<typeof alertVariants>;
export function Alert({ className, variant, ...props }: AlertProps) {
  return <div data-slot="alert" role="alert" className={cn(alertVariants({ variant }), className)} {...props} />;
}
export const AlertTitle = divSlot('alert-title', 'text-ui font-medium leading-snug tracking-tight');
export const AlertDescription = divSlot('alert-description', 'text-xs leading-relaxed text-muted-foreground');

export const Card = divSlot('card', 'flex flex-col gap-3 rounded-xl border border-border bg-card text-card-foreground');
export const CardHeader = divSlot('card-header', 'flex flex-col gap-1 px-4 pt-4');
export const CardTitle = divSlot('card-title', 'text-sm font-semibold leading-snug tracking-tight text-foreground');
export const CardContent = divSlot('card-content', 'px-4 pb-4');
export const CardFooter = divSlot('card-footer', 'flex items-center gap-2 border-t border-border px-4 py-3');

export type InputProps = React.ComponentProps<'input'>;
export function Input({ className, type, ...props }: InputProps) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        FIELD_CLS,
        'h-8 min-w-0 py-1 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-xs file:font-medium file:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export type TextareaProps = React.ComponentProps<'textarea'>;
export function Textarea({ className, ...props }: TextareaProps) {
  return <textarea data-slot="textarea" className={cn(FIELD_CLS, 'min-h-16 py-2', className)} {...props} />;
}

export type SwitchProps = React.ComponentProps<typeof SwitchP.Root>;
export function Switch({ className, ...props }: SwitchProps) {
  return (
    <SwitchP.Root
      data-slot="switch"
      className={cn(
        'peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-input transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary',
        className,
      )}
      {...props}
    >
      <SwitchP.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block size-4 rounded-full bg-background shadow-xs ring-0 transition-transform data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0.5"
      />
    </SwitchP.Root>
  );
}

export type ProgressProps = React.ComponentProps<typeof ProgressP.Root> & { indicatorClassName?: string };
export function Progress({ className, indicatorClassName, value, ...props }: ProgressProps) {
  const clamped = Math.min(100, Math.max(0, value ?? 0));
  return (
    <ProgressP.Root
      data-slot="progress"
      value={clamped}
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-secondary', className)}
      {...props}
    >
      <ProgressP.Indicator
        data-slot="progress-indicator"
        className={cn('h-full w-full flex-1 bg-primary transition-transform', indicatorClassName)}
        style={{ transform: `translateX(-${100 - clamped}%)` }}
      />
    </ProgressP.Root>
  );
}

export type SeparatorProps = React.ComponentProps<typeof SeparatorP.Root>;
export function Separator({ className, orientation = 'horizontal', decorative = true, ...props }: SeparatorProps) {
  return (
    <SeparatorP.Root
      data-slot="separator"
      decorative={decorative}
      orientation={orientation}
      className={cn(
        'shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-px',
        className,
      )}
      {...props}
    />
  );
}

export const Collapsible = (props: React.ComponentProps<typeof CollapsibleP.Root>) => (
  <CollapsibleP.Root data-slot="collapsible" {...props} />
);
export const CollapsibleTrigger = (props: React.ComponentProps<typeof CollapsibleP.CollapsibleTrigger>) => (
  <CollapsibleP.CollapsibleTrigger data-slot="collapsible-trigger" {...props} />
);
export const CollapsibleContent = (props: React.ComponentProps<typeof CollapsibleP.CollapsibleContent>) => (
  <CollapsibleP.CollapsibleContent data-slot="collapsible-content" {...props} />
);

export const Tabs = ({ className, ...props }: React.ComponentProps<typeof TabsP.Root>) => (
  <TabsP.Root data-slot="tabs" className={cn('flex flex-col gap-2', className)} {...props} />
);
export const TabsList = ({ className, ...props }: React.ComponentProps<typeof TabsP.List>) => (
  <TabsP.List
    data-slot="tabs-list"
    className={cn('inline-flex h-8 w-fit items-center justify-center rounded-md bg-muted p-0.5 text-muted-foreground', className)}
    {...props}
  />
);
export const TabsTrigger = ({ className, ...props }: React.ComponentProps<typeof TabsP.Trigger>) => (
  <TabsP.Trigger
    data-slot="tabs-trigger"
    className={cn(
      'inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-2.5 text-xs font-medium text-muted-foreground transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-xs [&_svg]:pointer-events-none [&_svg]:size-3.5 [&_svg]:shrink-0',
      className,
    )}
    {...props}
  />
);
export const TabsContent = ({ className, ...props }: React.ComponentProps<typeof TabsP.Content>) => (
  <TabsP.Content
    data-slot="tabs-content"
    className={cn(
      'flex-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background',
      className,
    )}
    {...props}
  />
);

export interface SegmentOption<V extends string> {
  value: V;
  label: React.ReactNode;
  icon?: React.ComponentType<{ className?: string }>;
}

/** A small exclusive choice (layout, theme…): same look as TabsList, but a plain value without tab panels. */
export function SegmentedControl<V extends string>({
  value,
  options,
  onChange,
  label,
  size = 'sm',
  className,
}: {
  value: V;
  options: readonly SegmentOption<V>[];
  onChange: (value: V) => void;
  label: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      data-slot="segmented"
      className={cn('inline-flex w-fit items-center gap-0.5 rounded-md bg-muted p-0.5', className)}
    >
      {options.map(({ value: v, label: text, icon: Icon }) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          onClick={() => onChange(v)}
          className={cn(
            'inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
            size === 'md' ? 'h-7 px-3 text-xs' : 'h-6 px-2 text-xs',
            value === v ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {Icon && <Icon className="size-3" />}
          {text}
        </button>
      ))}
    </div>
  );
}
