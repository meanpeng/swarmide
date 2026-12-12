import { useEffect, useRef, type ReactNode } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from '@/components/ui';

export interface QuickModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  icon: ReactNode;
  query: string;
  onQueryChange: (value: string) => void;
  placeholder: string;
  listId: string;
  expanded: boolean;
  activeDescendant?: string;
  itemCount: number;
  onStep: (delta: 1 | -1) => void;
  onConfirm: () => void;
  children: ReactNode;
}

/** CommandPalette 与 SearchModal 共用的顶部居中搜索弹窗（带 IME 组字保护与方向键导航）。 */
export function QuickModal({
  open,
  onOpenChange,
  title,
  description,
  icon,
  query,
  onQueryChange,
  placeholder,
  listId,
  expanded,
  activeDescendant,
  itemCount,
  onStep,
  onConfirm,
  children,
}: QuickModalProps) {
  const composingRef = useRef(false);
  useEffect(() => {
    if (!open) composingRef.current = false;
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-label={title}
        aria-labelledby={undefined}
        className="top-[14vh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[560px]"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 pr-11">
          {icon}
          <Input
            autoFocus
            role="combobox"
            aria-expanded={expanded}
            aria-controls={listId}
            aria-activedescendant={activeDescendant}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || itemCount === 0) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                onStep(e.key === 'ArrowDown' ? 1 : -1);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                onConfirm();
              }
            }}
            placeholder={placeholder}
            className="h-auto border-0 bg-transparent px-0 py-0 text-sm shadow-none focus-visible:ring-0"
          />
        </div>
        {children}
      </DialogContent>
    </Dialog>
  );
}
