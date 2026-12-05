import * as React from 'react';
import { cn } from '@/lib/utils';

const Card = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="card" className={cn('flex flex-col gap-3 rounded-xl border border-border bg-card text-card-foreground', className)} {...props} />;
const CardHeader = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="card-header" className={cn('flex flex-col gap-1 px-4 pt-4', className)} {...props} />;
const CardTitle = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="card-title" className={cn('text-sm font-semibold leading-snug tracking-tight text-foreground', className)} {...props} />;
const CardDescription = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="card-description" className={cn('text-xs text-muted-foreground', className)} {...props} />;
const CardContent = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="card-content" className={cn('px-4 pb-4', className)} {...props} />;
const CardFooter = ({ className, ...props }: React.ComponentProps<'div'>) => <div data-slot="card-footer" className={cn('flex items-center gap-2 border-t border-border px-4 py-3', className)} {...props} />;

export { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter };
