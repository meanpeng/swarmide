/** Text the kernel sends to seats: the mailbox batch of a turn / steer, and the per-seat system prompt. */
import type {
  AbsPath, ContextPaths, DraftAttachment, ReviewBlocker, Seat, SeatId, Task, TaskId, UserMessagePayload,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { clipText, formatInlineBlockers, formatInlineQuestions, formatInlineVerification, stripInlineVerificationText } from './mcp-compact';

export function formatMailboxBatch(store: Store, taskId: TaskId, seqs: number[], includeMentionMeta = false): { text: string; images: AbsPath[] } {
  const events = store.board.eventsBySeqs(taskId, seqs);
  const lines: string[] = [];
  const images: AbsPath[] = [];
  const seenImages = new Set<string>();
  for (const e of events) {
    const sender =
      e.from.kind === 'user'
        ? '用户'
        : e.from.kind === 'kernel'
          ? '内核'
          : e.fromSnapshot
            ? `${e.fromSnapshot.handle} · ${e.fromSnapshot.modelId}`
            : e.from.seatId;
    const rawPayload = e.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : null;
    const isDisputeForLead = includeMentionMeta && e.kind === 'gate' && rawPayload?.type === 'dispute';
    const verification = rawPayload?.verification as { source?: string; checks?: Array<{ command: string; exitCode: number; output: string }> } | undefined;
    const hasInlineVerification = e.kind === 'review_request' && verification?.source === 'author_reported' && Array.isArray(verification.checks) && verification.checks.length > 0;
    const rawBody = hasInlineVerification ? stripInlineVerificationText(e.body, verification) : e.body;
    const body = e.kind === 'review_request' && rawBody.length > 2400
      ? `${rawBody.slice(0, 2400)}…（完整提审见 #${e.seq}）`
      : isDisputeForLead && rawBody.length > 500
        ? `${clipText(rawBody, 500)}（完整申诉见 #${e.seq}）`
        : rawBody;
    let line = `[#${e.seq} 来自 ${sender}] ${body}`;
    if ((e.kind === 'review_request' || e.kind === 'review_verdict' || e.kind === 'handoff') && e.refs.length > 0) {
      line += `\n[关联记录，可用 board_read 读取] ${e.refs.map((seq) => `#${seq}`).join('、')}`;
    }

    const payload = e.payload as UserMessagePayload | null;
    const attachments: DraftAttachment[] = Array.isArray(payload?.attachments) ? payload!.attachments : [];
    if (attachments.length > 0) {
      const fileRefs: string[] = [];
      const imgRefs: string[] = [];
      for (const att of attachments) {
        if (att.kind === 'image') {
          if (!seenImages.has(att.path)) {
            seenImages.add(att.path);
            images.push(att.path);
          }
          imgRefs.push(`${att.name} (${att.path})`);
        } else {
          fileRefs.push(`${att.relativePath ?? att.name} (${att.path})`);
        }
      }
      if (imgRefs.length > 0) line += `\n[附带图片] ${imgRefs.join('；')}`;
      if (fileRefs.length > 0) line += `\n[引用文件] ${fileRefs.join('；')}`;
    }

    // S3: structured mention metadata for lead orchestration (ARCHITECTURE §7).
    if (includeMentionMeta) {
      const seen = new Set<SeatId>();
      const meta: string[] = [];
      for (const m of store.board.mentionsOf(taskId, e.seq)) {
        if (seen.has(m.seatId)) continue;
        seen.add(m.seatId);
        const s = store.tasks.getSeat(taskId, m.seatId);
        if (s) meta.push(`@${s.handle}(${s.model.backend}/${s.model.modelId}, ${s.access}, ${s.runtime})`);
      }
      if (meta.length > 0) line += `\n[提及成员] ${meta.join('；')}`;
    }
    // Ids the seat needs for tool calls live here (not in the user-facing body).
    const ref = toolReferenceLine(e.kind, e.payload, e.seq);
    if (ref) line += `\n${ref}`;
    if (e.kind === 'handoff' && rawPayload?.type === 'assign') {
      line += formatContextPaths('派活范围', rawPayload.ownedPaths as ContextPaths | undefined);
    } else if (e.kind === 'review_request') {
      line += formatContextPaths('改动路径', rawPayload?.changedPaths as ContextPaths | undefined);
    }


    if (includeMentionMeta && e.kind === 'gate' && rawPayload) {
      if (rawPayload.decisionOwner === 'lead' && rawPayload.status === 'pending') {
        line += formatLeadPendingDecisionNotice(e.seq, rawPayload);
      } else if (rawPayload.type === 'dispute') {
        line += formatLeadDisputeNotice(e.seq, rawPayload);
      }
    }
    if (rawPayload?.type === 'assign' && rawPayload.verificationAvailable === true) {
      const checks = store.tasks.getTask(e.taskId)?.contract?.deliveryChecks;
      line += checks?.length
        ? '\n[交付验证] 直接用 submit_for_review 提审，内核会先检查候选提交。'
        : '\n[交付验证] 改完后调 prepare_delivery_check，在工作树跑验证，并用 submit_for_review 附 preparedSeq 与检查摘录。';
    }
    if (hasInlineVerification && verification?.checks) {
      line += `\n[作者验证摘录]\n${formatInlineVerification(verification.checks, 300)}`;
    }
    const reviewRound = typeof rawPayload?.round === 'number' ? rawPayload.round : null;
    if (e.kind === 'review_request' && reviewRound !== null && reviewRound >= 2) {
      line += `\n[复审收敛准则] 第 ${reviewRound} 轮复审：聚焦核验上轮阻断项修复与是否引入回归；非严重缺陷、安全漏洞或数据损坏的新长尾边角请放入 suggestions。`;
    }
    const deliverySha = typeof rawPayload?.deliverySha === 'string' ? rawPayload.deliverySha : null;
    if (e.kind === 'review_request' && ref && deliverySha && deliverySha !== 'no-git-commit') {
      line += '\n[审查复跑] 需补测时调 run_review_check（可用 filter 跑子集），等结果回传后再提交审查结论。';
    }
    const isRejectedForAuthor = !includeMentionMeta && (
      (e.kind === 'review_verdict' && rawPayload?.verdict === 'changes_requested')
      || (e.kind === 'handoff' && rawPayload?.type === 'review_round_feedback')
    );
    if (isRejectedForAuthor) {
      line += '\n[申诉权] 若阻断违背前提、超范围、属极端构造或事实误读，可附证据调 dispute（传 blockerIds）提请主控仲裁；其余真问题直接修复。';
    }
    lines.push(line);
  }
  return { text: lines.join('\n\n'), images };
}

function formatContextPaths(label: string, sample: ContextPaths | undefined): string {
  if (!sample || !Array.isArray(sample.paths) || !sample.total) return '';
  const list = sample.paths.map((name) => JSON.stringify(name)).join('、');
  const remaining = sample.total - sample.paths.length;
  return `\n[${label}] ${list}${remaining > 0 ? `${list ? '；' : ''}另有 ${remaining} 项` : ''}`;
}

function formatLeadPendingDecisionNotice(gateSeq: number, p: Record<string, unknown>): string {
  if (p.type === 'review_escalation') {
    const blockers = Array.isArray(p.blockers) ? (p.blockers as ReviewBlocker[]) : [];
    const inline = blockers.length ? `\n${formatInlineBlockers(blockers, 900)}` : '';
    return `\n[待主控裁决] gateSeq=${gateSeq}，可直接 resolve_decision(reopen/waive) 或 arbitrate_review 降级阻断。${inline}`;
  }
  if (p.type === 'ask_user') {
    const inline = formatInlineQuestions(p, gateSeq, 900);
    const action = inline.truncated
      ? `先按 #${gateSeq}（或 pending_decisions）核对完整选项，再用 resolve_decision(decision="answer") 回复。`
      : '直接调用 resolve_decision(decision="answer") 回复。';
    return `\n[待主控裁决] gateSeq=${gateSeq}，${action}${inline.text ? `\n${inline.text}` : ''}`;
  }
  if (p.type === 'quota_blocked') {
    return `\n[待主控裁决] gateSeq=${gateSeq}，可直接 resolve_decision(decision="wait") 或 switch_model 换模型。`;
  }
  return `\n[待主控裁决] gateSeq=${gateSeq}，可直接调用 resolve_decision 处理。`;
}

function formatLeadDisputeNotice(disputeSeq: number, p: Record<string, unknown>): string {
  const blockers = Array.isArray(p.disputedBlockers)
    ? (p.disputedBlockers as Array<ReviewBlocker & { index?: number; id?: string }>)
    : [];
  const inline = blockers.length ? `\n${formatInlineBlockers(blockers, 600)}` : '';
  return `\n[申诉待仲裁] disputeSeq=${disputeSeq}。核对证据后，可用 arbitrate_review（传 disputeSeq 或 demoteIds）精确降级不成立阻断，或 board_post 回复驳回。${inline}`;
}

/**
 * Internal identifiers a seat must pass to MCP tools (assignmentId / reviewedSha). Board bodies are written for the
 * user in plain language, so the ids travel in the structured payload and are appended to the mailbox text only.
 */
function toolReferenceLine(kind: string, payload: unknown, seq?: number): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.assignmentId !== 'string') return null;
  const isRef = kind === 'review_request'
    || (kind === 'review_verdict' && p.verdict === 'changes_requested')
    || (kind === 'gate' && (p.type === 'review_escalation' || p.type === 'dispute'))
    || p.type === 'assign' || p.type === 'delivery_check_failed' || p.type === 'delivery_preflight_failed' || p.type === 'review_check_result'
    || p.type === 'review_escalation_decision' || p.type === 'integration_conflict' || p.type === 'review_round_feedback';
  if (!isRef) return null;
  const parts = [`assignmentId=${p.assignmentId}`];
  if (typeof p.round === 'number') parts.push(`round=${p.round}`);
  if (kind === 'gate' && p.type === 'dispute' && typeof seq === 'number') parts.push(`disputeSeq=${seq}`);
  if (typeof p.deliverySha === 'string') parts.push(`reviewedSha=${p.deliverySha}`);
  else if (typeof p.reviewedSha === 'string') parts.push(`reviewedSha=${p.reviewedSha}`);
  if (typeof p.previousDeliverySha === 'string') parts.push(`previousDeliverySha=${p.previousDeliverySha}`);
  if (typeof p.baseSha === 'string') parts.push(`${p.type === 'assign' ? 'worktreeStartSha' : 'diffBaseSha'}=${p.baseSha}`);
  return `[工具参数，仅供调用工具，勿向用户复述] ${parts.join('；')}`;
}

export function buildSystemPrompt(task: Task, seat: Seat, experienceSection?: string | null, leadFullAccess = false): string {
  const parts: string[] = [];
  parts.push(`你是 SwarmIDE 任务「${task.title}」中的成员「${seat.handle}」（role=${seat.role}，access=${seat.access}）。`);
  if (seat.charter.responsibility) parts.push(`职责：${seat.charter.responsibility}`);
  if (seat.charter.deliverables.length) parts.push(`交付物：${seat.charter.deliverables.join('、')}`);
  if (seat.charter.ownedPaths.length) parts.push(`负责目录/文件：${seat.charter.ownedPaths.join('、')}`);
  if (seat.charter.forbidden.length) parts.push(`禁止修改：${seat.charter.forbidden.join('、')}`);
  if (task.contract) {
    parts.push(`任务完成标准：${task.contract.doneCriteria.join('；')}`);
    if (task.contract.constraints.length) parts.push(`硬约束：${task.contract.constraints.join('；')}`);
    if (task.contract.outOfScope.length) parts.push(`明确不做：${task.contract.outOfScope.join('；')}`);
  }
  parts.push('长回合中途汇报才用 board_post(silent=true)，勿与末回复重复；需对方接手/回复才定向投递并写明下一步。');
  if (seat.role === 'lead') {
    parts.push('主理原则：单个简单任务主控直接完成，不派成员。需分工时按风险、够用即可选型，尊重用户指定，默认中文名。招聘/大派活前查 check_resources（治理加 includeRoster=true），看相对成本档与分档记分卡；成员名单模型仅为默认建议。中低难度及一次性侦察用低成本模型（propose_staffing 省 effort 自动取中低档，临时侦察传 ephemeral=true），缺执行样本可先试小单；中高难度再用中高成本模型；并发/权限/迁移/安全/公共契约等高风险才点名高档独立深审，并先派跨模型只读幕僚给反例（不先亮倾向）。避低额后端，优先复用成员。');
    parts.push('审查：简单实现可跳过审查或由主控直审（assign 不传 checkers）；需提审的写交付遵循作者不自审，assign 显式只传一名 checker，高风险再多人；咨询/侦察不传 checkers（直接 report_done 结案）。任务内换档：assign 不收 model，先对空闲成员 switch_model（显式传 effort，省略即 null；AGY 用 check_resources 的基础 ID+支持档位）再 assign，仅影响本任务；勿用同名招聘或 revise_roster 代替。');
    parts.push('派活前定 set_task_contract；独立交付并行，有依赖等合入后再派。续作留上下文，跨阶段可 reset，用量达 50% 可 compact。对用户用平实语言与 #序号，省内部 ID。');
    parts.push('多成员阶段计划中用 @成员名 标注参与成员。');
    parts.push(leadFullAccess
      ? '当前完全放行：propose_staffing/revise_roster 立即生效；成员待裁决直接 resolve_decision 或 switch_model，脱离前提阻断可 arbitrate_review。向用户澄清必须调 swarm MCP 的 ask_user（1~4 选项题，推荐置顶标 (Recommended)，2 分钟无操作自动采纳），禁调 CLI 内置 ask_question/AskUserQuestion。'
      : '招聘与花名册变更待用户批准。向用户澄清必须调 swarm MCP 的 ask_user（1~4 选项题，推荐置顶标 (Recommended)），禁调 CLI 内置 ask_question/AskUserQuestion；简单事实先自查。');
    parts.push('纯内部调度无需汇报用户时，末回复仅输出 [SILENT] 静默收尾；向用户收尾时汇报交付结果和验证，遇可复用 harness 问题再说明根因。');
  } else {
    parts.push(leadFullAccess
      ? '主控已完全放行，需澄清必须调 swarm MCP 的 ask_user 交主控裁决，禁调 CLI 内置 ask_question/AskUserQuestion。'
      : '需向用户澄清必须调 swarm MCP 的 ask_user，禁调 CLI 内置 ask_question/AskUserQuestion。');
    parts.push('协作原则：用 swarm 工具同步/交接，禁自行 git commit/push（交付时内核代提交），禁调内置子代理/Agent 工具套娃（需并行拆活请提给主控）；硬约束内自主选更优方案，提审/审查后一句话确认，测试优先摘录。');
    parts.push(seat.access === 'read'
      ? '只读职责：审查按 review_verdict 区分阻断与建议；咨询/侦察给基于事实的结论、证据与反例，完成后调 report_done（带派活单时传 assignmentId）。'
      : task.contract?.deliveryChecks?.length
        ? '写交付流程：改完后调 submit_for_review，内核先跑任务约定的检查。参与审查时按 review_verdict 区分阻断与建议。'
        : '写交付流程：改完后调 prepare_delivery_check，在工作树跑验证，再用 submit_for_review 附 preparedSeq 与检查摘录（禁带凭证）；参与审查时按 review_verdict 区分阻断与建议。');
  }
  if (experienceSection) parts.push(experienceSection);
  return parts.join('\n');
}
