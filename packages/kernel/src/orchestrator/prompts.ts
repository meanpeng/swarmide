/** Text the kernel sends to seats: the mailbox batch of a turn / steer, and the per-seat system prompt. */
import type {
  AbsPath,
  ContextPaths,
  DraftAttachment,
  ReviewBlocker,
  Seat,
  SeatId,
  SessionHandle,
  Task,
  TaskId,
  UserMessagePayload,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { clipText, formatInlineBlockers, formatInlineQuestions } from './mcp-compact';

export function formatMailboxBatch(
  store: Store,
  taskId: TaskId,
  seqs: number[],
  includeMentionMeta = false,
): { text: string; images: AbsPath[] } {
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
    const body =
      e.kind === 'review_request' && e.body.length > 2400
        ? `${e.body.slice(0, 2400)}…（完整提审见 #${e.seq}）`
        : isDisputeForLead && e.body.length > 500
          ? `${clipText(e.body, 500)}（完整申诉见 #${e.seq}）`
          : e.body;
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
      line += '\n[交付] 调用 submit_for_review，内核会检查候选提交。';
    }
    const reviewRound = typeof rawPayload?.round === 'number' ? rawPayload.round : null;
    if (e.kind === 'review_request' && reviewRound !== null && reviewRound >= 2) {
      line += `\n[复审收敛准则] 第 ${reviewRound} 轮复审：聚焦核验上轮阻断项修复与是否引入回归；非严重缺陷、安全漏洞或数据损坏的新长尾边角请放入 suggestions。`;
    }
    const deliverySha = typeof rawPayload?.deliverySha === 'string' ? rawPayload.deliverySha : null;
    if (e.kind === 'review_request' && ref && deliverySha && deliverySha !== 'no-git-commit') {
      line += '\n[待审代码] 用上述参数加 diffPath="*" 调 read_review_candidate 查看差异；读固定提交源码时改用 readPath（仓库相对路径）。';
    }
    if (e.kind === 'system' && rawPayload?.type === 'seat_resumed') {
      line += '\n[续跑指引] 上次运行被中断。请先核对已完成的操作和当前状态，不要盲目重做，只继续未完成的部分。';
      if (includeMentionMeta) {
        const resuming = Array.isArray(rawPayload.alsoResumingHandles)
          ? rawPayload.alsoResumingHandles.filter((h): h is string => typeof h === 'string' && h.length > 0)
          : [];
        const activeSeats = new Map(
          store.tasks
            .listSeats(taskId)
            .filter((s) => s.lifecycle === 'active')
            .map((s) => [s.id, s]),
        );
        const open = store.workflow
          .assignmentsOf(taskId)
          .filter((a) => activeSeats.has(a.seatId) && a.state !== 'accepted' && a.state !== 'cancelled');
        if (resuming.length || open.length) {
          const parts: string[] = [];
          if (resuming.length) parts.push(`成员 ${resuming.map((h) => `@${h}`).join('、')} 正在同步自动续跑`);
          if (open.length) {
            const list = open
              .slice(0, 6)
              .map((a) => `${a.id}（@${activeSeats.get(a.seatId)!.handle}，${a.state}，${a.title}）`)
              .join('、');
            parts.push(`在途派工单：${list}${open.length > 6 ? ` 等 ${open.length} 项` : ''}`);
          }
          line += `\n[避免重复派活] ${parts.join('；')}。请先核对现状（可用 check_resources / board_read），不要对已有在途工作的成员重复派活；若只需等待成员交付，请直接回复 [SILENT]。`;
        }
      }
    }
    const isRejectedForAuthor =
      !includeMentionMeta &&
      ((e.kind === 'review_verdict' && rawPayload?.verdict === 'changes_requested') ||
        (e.kind === 'handoff' && rawPayload?.type === 'review_round_feedback'));
    if (isRejectedForAuthor) {
      line +=
        '\n[申诉权] 若阻断违背前提、超范围、属极端构造或事实误读，可附证据调 dispute（传 blockerIds）提请主控仲裁；其余真问题直接修复。';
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
  const blockers = Array.isArray(p.disputedBlockers) ? (p.disputedBlockers as Array<ReviewBlocker & { index?: number; id?: string }>) : [];
  const inline = blockers.length ? `\n${formatInlineBlockers(blockers, 600)}` : '';
  return `\n[申诉待仲裁] disputeSeq=${disputeSeq}。核对证据后用 arbitrate(decision="demote"，传 disputeSeq 或 demoteIds) 精确降级不成立阻断，或用其它仲裁决定收尾。${inline}`;
}

/**
 * Internal identifiers a seat must pass to MCP tools (assignmentId / reviewedSha). Board bodies are written for the
 * user in plain language, so the ids travel in the structured payload and are appended to the mailbox text only.
 */
function toolReferenceLine(kind: string, payload: unknown, seq?: number): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.assignmentId !== 'string') return null;
  const isRef =
    kind === 'review_request' ||
    (kind === 'review_verdict' && p.verdict === 'changes_requested') ||
    (kind === 'gate' && (p.type === 'review_escalation' || p.type === 'dispute')) ||
    p.type === 'assign' ||
    p.type === 'delivery_preflight_failed' ||
    p.type === 'review_escalation_decision' ||
    p.type === 'integration_conflict' ||
    p.type === 'review_round_feedback' ||
    p.type === 'arbitration_pending' ||
    p.type === 'arbitration_overdue';
  if (!isRef) return null;
  const parts = [`assignmentId=${p.assignmentId}`];
  if (typeof p.round === 'number') parts.push(`round=${p.round}`);
  if (kind === 'gate' && p.type === 'dispute' && typeof seq === 'number') parts.push(`disputeSeq=${seq}`);
  if (kind === 'review_request' && typeof p.deliverySha === 'string') parts.push(`reviewedSha=${p.deliverySha}`);
  return `[工具参数，仅供调用工具，勿向用户复述] ${parts.join('；')}`;
}

/** Model-selection guidance for the lead, returned by check_resources at hiring time instead of living in the resident prompt. */
export const STAFFING_GUIDE =
  '按风险、够用即可选型；成员名单里的模型仅为默认建议，参考相对成本档与分档记分卡。中低难度及一次性侦察用低成本模型，缺执行样本可先试小单；中高难度再用中高成本模型；并发/权限/迁移/安全/公共契约等高风险才点名高档独立深审；结论只靠单一模型判断且出错代价高时，跨模型的只读独立意见通常值得，请它找反例时先别亮出你的倾向。避开额度低的后端，优先复用已有成员。';

function contractText(contract: Task['contract']): string {
  if (!contract) return '';
  return [
    '任务完成标准：' + contract.doneCriteria.join('；'),
    contract.constraints.length && '硬约束：' + contract.constraints.join('；'),
    contract.outOfScope.length && '明确不做：' + contract.outOfScope.join('；'),
    contract.deliveryChecks?.length && '交付检查：' + contract.deliveryChecks.join('、'),
  ]
    .filter(Boolean)
    .join('\n');
}

// Native resumes may keep the old system prompt. Confirm the current version once on an unknown handle.
const knownContracts = new WeakMap<SessionHandle, string>();
export function rememberInitialContract(handle: SessionHandle, task: Task) {
  knownContracts.set(handle, contractText(task.contract));
}
export function contractUpdate(handle: SessionHandle, contract: Task['contract'], pending?: string) {
  const version = contractText(contract);
  if (version === (pending ?? knownContracts.get(handle) ?? '')) return;
  return { version, text: '[任务约定更新，以此为准]\n' + (version || '原约定已清除'), commit: () => knownContracts.set(handle, version) };
}

export function buildSystemPrompt(
  task: Task,
  seat: Seat,
  experienceSection?: string | null,
  isolatedLeadWorktreePath?: string | null,
): string {
  const parts: string[] = [];
  parts.push(`你是 SwarmIDE 任务「${task.title}」中的成员「${seat.handle}」（role=${seat.role}，access=${seat.access}）。`);
  if (seat.role === 'lead' && isolatedLeadWorktreePath) {
    parts.push(
      `当前任务运行在独立 Git 工作树（${isolatedLeadWorktreePath}，目标分支 ${task.targetBranch ?? 'HEAD'}），改动落在此工作树，不影响主目录${task.projectDir ? ` ${task.projectDir}` : ''}；完成后由用户在界面合入目标分支。`,
    );
  }
  if (seat.charter.responsibility) parts.push(`职责：${seat.charter.responsibility}`);
  if (seat.charter.deliverables.length) parts.push(`交付物：${seat.charter.deliverables.join('、')}`);
  if (seat.charter.ownedPaths.length) parts.push(`负责目录/文件：${seat.charter.ownedPaths.join('、')}`);
  if (seat.charter.forbidden.length) parts.push(`禁止修改：${seat.charter.forbidden.join('、')}`);
  if (task.contract) parts.push(contractText(task.contract));
  parts.push('长回合中途汇报才用 board_post(silent=true)，勿与末回复重复；需对方接手/回复才定向投递并写明下一步。');
  if (seat.role === 'lead') {
    parts.push(
      '主理原则：单个简单任务主控直接完成，不派成员。需分工时先查 check_resources，用户指定模型时按 backend/modelId 查询，否则按 staffingGuide 选型（按风险、够用即可）。',
    );
    parts.push(
      '派活：成员看不到你和用户的对话，assign.brief 就是它拿到的全部信息，写清目标、范围、不做什么和怎么验收。派活前定 set_task_contract；独立交付并行，有依赖等合入后再派；多成员阶段计划中用 @成员名 标注参与成员。',
    );
    parts.push(
      '审查：独立审查人写进作者的 assign.checkers，提审后内核自动通知；通常一人，高风险再加。不指定时审查落回主控自己，只适合简单实现；用户或任务要求独立审查时必须指定他人，自己派的活自己审等于没审。咨询/侦察不传 checkers，由成员 report_done。',
    );
    parts.push(
      '待你处理的事项（成员待裁决、仲裁、命令申请、额度阻塞）到达时会附带操作提示，按提示调用对应工具；这些事项不处理，成员就一直停着。',
    );
    parts.push(
      '对用户：用平实语言与 #序号，省内部 ID；简单事实先自查。澄清必须调 swarm MCP 的 ask_user，禁调 CLI 内置 ask_question/AskUserQuestion（它们绕过看板，用户看不到也答不了）。纯调度无需汇报时末回复只写 [SILENT]；对用户先说交付结果，再简述验证、遗留问题与可复用的 harness 教训。',
    );
  } else {
    parts.push(
      '需澄清必须调 swarm MCP 的 ask_user 交主控裁决，禁调 CLI 内置 ask_question/AskUserQuestion（它们绕过看板，主控和用户都收不到）。',
    );
    parts.push(
      '协作原则：用 swarm 工具同步/交接，禁自行 git commit/push（交付时内核代提交），禁调内置子代理/Agent 工具（其开销和过程主控与看板都看不到；需并行拆活请提给主控）；硬约束内自主选更优方案，测试只摘关键输出；按回执简答，省内部 ID，勿重复。',
    );
    parts.push(
      seat.access === 'read'
        ? '只读职责：审查用 review_verdict 区分阻断与建议，提交即结案，勿再调 report_done。仅咨询/侦察调 report_done（有单号则传 assignmentId）。'
        : task.contract?.deliveryChecks?.length
          ? '写交付流程：改完后调 submit_for_review，内核先跑任务约定的检查。参与审查时按 review_verdict 区分阻断与建议。'
          : '写交付流程：改完后调用 submit_for_review，内核会检查候选；参与审查时按 review_verdict 区分阻断与建议。',
    );
  }
  if (experienceSection) parts.push(experienceSection);
  return parts.join('\n');
}
