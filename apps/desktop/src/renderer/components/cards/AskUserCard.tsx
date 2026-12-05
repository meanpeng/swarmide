import { useRef, useState } from 'react';
import { AlertCircle, Check, CheckCircle2, HelpCircle, Loader2, Send } from 'lucide-react';
import type { AskUserGatePayload } from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button, Input } from '@/components/ui';
import { SeatAvatar } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';

export interface AskUserSubmission { answer: string; selectedOptions: string[]; customText: string; }

export function formatAskUserAnswer(selectedOptions: string[], customText: string): string {
  const trimmed = customText.trim();
  if (selectedOptions.length > 0 && trimmed) return `${selectedOptions.join('、')}\n补充说明：${trimmed}`;
  return selectedOptions.length > 0 ? selectedOptions.join('、') : trimmed;
}

export interface AskUserCardProps {
  payload: AskUserGatePayload;
  askerHandle?: string;
  multiSelect?: boolean;
  inDock?: boolean;
  onSubmit?: (submission: AskUserSubmission) => Promise<void> | void;
}

export function AskUserCard({ payload, askerHandle, multiSelect, inDock = false, onSubmit }: AskUserCardProps) {
  const displayHandle = askerHandle || payload.seatHandle || '主控';
  const isMulti = multiSelect ?? Boolean(payload.multiSelect);
  const [selectedOptions, setSelectedOptions] = useState<string[]>(payload.selectedOptions ?? []);
  const [customText, setCustomText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localResolved, setLocalResolved] = useState<AskUserSubmission | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const busyRef = useRef(false);

  const isResolved = payload.status === 'resolved' || localResolved !== null;
  const resolvedAnswer = localResolved?.answer ?? payload.answer ?? (payload.selectedOptions?.length ? payload.selectedOptions.join('、') : '已提交回答');
  const resolvedSelectedOptions = localResolved?.selectedOptions ?? payload.selectedOptions ?? [];

  if (isResolved) {
    return (
      <ActivityDisclosure
        data-testid="ask-user-receipt"
        open={receiptOpen}
        onOpenChange={setReceiptOpen}
        icon={<CheckCircle2 className="text-muted-foreground" />}
        label={<><span className="text-foreground/85">已回答 @{displayHandle}</span><span className="mx-1.5 text-muted-foreground/60">·</span><MarkdownContent content={resolvedAnswer} inline interactiveLinks={false} /></>}
      >
        <div className="space-y-0.5"><div className="text-2xs text-muted-foreground">原问题</div><div className="text-foreground"><MarkdownContent content={payload.question} compact preserveLineBreaks /></div></div>
        <div className="space-y-1">
          <div className="text-2xs text-muted-foreground">{payload.decisionOwner === 'lead' ? '主控回答' : '你的回答'}</div>
          {resolvedSelectedOptions.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {resolvedSelectedOptions.map((opt) => (
                <Badge key={opt} variant="success"><Check className="size-2.5 shrink-0" /><MarkdownContent content={opt} inline interactiveLinks={false} /></Badge>
              ))}
            </div>
          )}
          <div className="text-foreground"><MarkdownContent content={resolvedAnswer} compact preserveLineBreaks /></div>
        </div>
      </ActivityDisclosure>
    );
  }

  const trimmedCustom = customText.trim();
  const canSubmit = selectedOptions.length > 0 || trimmedCustom.length > 0;

  const toggleOption = (opt: string) => {
    if (busy) return;
    setError(null);
    setSelectedOptions((prev) =>
      isMulti ? (prev.includes(opt) ? prev.filter((x) => x !== opt) : [...prev, opt]) : prev.length === 1 && prev[0] === opt ? [] : [opt],
    );
  };

  const handleSubmit = async () => {
    if (busyRef.current || !canSubmit) return;
    const submission: AskUserSubmission = { answer: formatAskUserAnswer(selectedOptions, trimmedCustom), selectedOptions: [...selectedOptions], customText: trimmedCustom };
    busyRef.current = true; setBusy(true); setError(null);
    try {
      await onSubmit?.(submission);
      setLocalResolved(submission);
    } catch (err) {
      setError((err instanceof Error ? err.message : String(err)) || '提交回答失败，请重试');
    } finally { busyRef.current = false; setBusy(false); }
  };

  return (
    <div data-testid="ask-user-card" className={inDock ? 'space-y-2.5' : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs'}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <SeatAvatar handle={displayHandle} size={22} />
          <span className="truncate text-ui font-semibold text-foreground">@{displayHandle}</span>
          <Badge variant="info" className="shrink-0"><HelpCircle className="size-3" /><span>向你提问</span></Badge>
        </div>
        {payload.options.length > 0 && <span className="shrink-0 text-2xs text-muted-foreground">{isMulti ? '可多选' : '单选或补充说明'}</span>}
      </div>

      <div data-testid="ask-user-question" className="break-words text-ui text-foreground">
        <MarkdownContent content={payload.question} compact preserveLineBreaks />
      </div>

      {payload.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="建议选项">
          {payload.options.map((option, idx) => {
            const selected = selectedOptions.includes(option);
            return (
              <button
                key={`${idx}-${option}`}
                type="button"
                disabled={busy}
                aria-pressed={selected}
                data-testid={`ask-user-option-${idx}`}
                onClick={() => toggleOption(option)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                  selected
                    ? 'border-info bg-info/10 text-info-subtle-foreground'
                    : 'border-border bg-background text-foreground hover:border-info/40 hover:bg-info/5'
                }`}
              >
                <span className={`flex size-3.5 shrink-0 items-center justify-center rounded-full border ${selected ? 'border-info bg-info text-info-foreground' : 'border-input bg-background'}`}>
                  {selected && <Check className="size-2.5 stroke-[2.5]" />}
                </span>
                <span><MarkdownContent content={option} inline interactiveLinks={false} /></span>
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-2 pt-0.5">
        <Input
          type="text"
          value={customText}
          disabled={busy}
          data-testid="ask-user-custom-input"
          onChange={(e) => { setCustomText(e.target.value); if (error) setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void handleSubmit(); } }}
          placeholder={payload.options.length > 0 ? '补充说明或输入自定义回答…' : '输入你的回答…'}
          className="min-w-0 flex-1 rounded-lg"
        />
        <Button type="button" size="default" disabled={busy || !canSubmit} data-testid="ask-user-submit-btn" onClick={() => void handleSubmit()} className="shrink-0 rounded-lg">
          {busy ? <><Loader2 className="size-3.5 animate-spin" /><span>提交中…</span></> : <><Send className="size-3" /><span>提交回答</span></>}
        </Button>
      </div>

      {error && (
        <Alert variant="destructive" data-testid="ask-user-error" className="rounded-md px-2.5 py-1.5">
          <AlertCircle className="size-3.5 shrink-0" /><AlertDescription className="text-xs text-destructive-subtle-foreground">{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
