/** Text the kernel sends to seats: the mailbox batch of a turn / steer, and the per-seat system prompt. */
import type { AbsPath, DraftAttachment, Seat, SeatId, Task, TaskId, UserMessagePayload } from '@swarmide/shared';
import type { Store } from '../db/store';

export function formatMailboxBatch(store: Store, taskId: TaskId, seqs: number[], includeMentionMeta = false): { text: string; images: AbsPath[] } {
  const events = store.eventsBySeqs(taskId, seqs);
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
    const body = e.kind === 'review_request' && e.body.length > 1600
      ? `${e.body.slice(0, 1600)}…（完整提审见 #${e.seq}）`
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
      for (const m of store.mentionsOf(taskId, e.seq)) {
        if (seen.has(m.seatId)) continue;
        seen.add(m.seatId);
        const s = store.getSeat(taskId, m.seatId);
        if (s) meta.push(`@${s.handle}(${s.model.backend}/${s.model.modelId}, ${s.access}, ${s.runtime})`);
      }
      if (meta.length > 0) line += `\n[提及职位] ${meta.join('；')}`;
    }
    // Ids the seat needs for tool calls live here (not in the user-facing body).
    const ref = toolReferenceLine(e.kind, e.payload);
    if (ref) line += `\n${ref}`;
    const assignment = e.payload as { type?: string; verificationAvailable?: boolean } | null;
    const decision = e.payload as { decisionOwner?: string; status?: string; options?: string[] } | null;
    if (includeMentionMeta && e.kind === 'gate' && decision?.decisionOwner === 'lead' && decision.status === 'pending') {
      line += `\n[待主控裁决] 用 pending_decisions 查询详情，再用 resolve_decision 处理 gateSeq=${e.seq}。`;
      if (decision.options?.length) line += ` 候选项：${decision.options.join('、')}`;
    }
    if (assignment?.type === 'assign' && assignment.verificationAvailable) {
      line += '\n[交付验证] 先按项目约定准备环境。代码完成后调用 prepare_delivery_check，在返回的工作树运行项目验证，并用 submit_for_review 提交实际命令、退出码及日志摘录。';
    }
    const verification = (e.payload as { verification?: { source?: string } } | null)?.verification;
    if (verification?.source === 'author_reported') {
      line += `\n[验证证据] 用 board_read 读取 #${e.seq} 的命令、退出码和日志摘录。验证结果由作者报告。`;
    }
    const deliverySha = (e.payload as { deliverySha?: string } | null)?.deliverySha;
    if (e.kind === 'review_request' && ref && deliverySha && deliverySha !== 'no-git-commit') {
      line += '\n[审查复跑] 需要补测时，用 run_review_check 列出或运行该提交里的项目检查脚本。已启动的检查会回送结果，收到后再提交审查结论。';
    }
    if (e.kind === 'system' && assignment?.type === 'review_check_result') {
      line += `\n[复跑证据] 用 board_read 读取 #${e.seq} 的日志摘录。环境未就绪或超时的检查没有通过结论。`;
    }
    lines.push(line);
  }
  return { text: lines.join('\n\n'), images };
}

/**
 * Internal identifiers a seat must pass to MCP tools (assignmentId / reviewedSha). Board bodies are written for the
 * user in plain language, so the ids travel in the structured payload and are appended to the mailbox text only.
 */
function toolReferenceLine(kind: string, payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.assignmentId !== 'string') return null;
  const isRef = kind === 'review_request' || p.type === 'assign' || p.type === 'delivery_check_failed' || p.type === 'review_check_result' ||
    p.type === 'review_escalation_decision' || p.type === 'integration_conflict' || p.type === 'review_round_feedback';
  if (!isRef) return null;
  const parts = [`assignmentId=${p.assignmentId}`];
  if (typeof p.round === 'number') parts.push(`round=${p.round}`);
  if (typeof p.deliverySha === 'string') parts.push(`reviewedSha=${p.deliverySha}`);
  if (typeof p.previousDeliverySha === 'string') parts.push(`previousDeliverySha=${p.previousDeliverySha}`);
  if (typeof p.baseSha === 'string') parts.push(`diffBaseSha=${p.baseSha}`);
  return `[工具参数，仅供调用工具，勿向用户复述] ${parts.join('；')}`;
}

export function buildSystemPrompt(task: Task, seat: Seat, experienceSection?: string | null, leadFullAccess = false): string {
  const parts: string[] = [];
  parts.push(`你是 SwarmIDE 任务「${task.title}」中的岗位「${seat.handle}」（role=${seat.role}，access=${seat.access}）。`);
  if (seat.charter.responsibility) parts.push(`职责：${seat.charter.responsibility}`);
  if (seat.charter.deliverables.length) parts.push(`交付物：${seat.charter.deliverables.join('、')}`);
  if (seat.charter.ownedPaths.length) parts.push(`负责目录/文件：${seat.charter.ownedPaths.join('、')}`);
  if (seat.charter.forbidden.length) parts.push(`禁止修改：${seat.charter.forbidden.join('、')}`);
  if (task.contract) {
    parts.push(`任务完成标准：${task.contract.doneCriteria.join('；')}`);
    if (task.contract.constraints.length) parts.push(`硬约束：${task.contract.constraints.join('；')}`);
    if (task.contract.outOfScope.length) parts.push(`明确不做：${task.contract.outOfScope.join('；')}`);
  }
  parts.push('日常进度用 board_post(silent=true) 记在看板。需要对方接手、回复或解除阻断时，才定向投递，并写明下一步。');
  if (seat.role === 'lead') {
    parts.push('主理原则：按岗择优、尊重用户指定、交叉审查。岗位默认用简明中文名，用户指定英文时用英文。');
    parts.push('招聘或派发大任务前用 check_resources 查额度、模型和在岗成员。常规任务用轻量模型或中低档，难题与核心审查用旗舰高档。优先复用岗位，空闲时可用 switch_model 调整。避开低额或耗尽的后端，多账号池按池内可用账号判断。');
    parts.push('派活说明事实和硬约束，实现细节交给成员。相关续作保留上下文，独立阶段合入后可对空闲岗位 reset，长任务用量达 50% 可 compact。对用户用平实语言，省略内部标识，用 #序号 引用看板。');
    parts.push(leadFullAccess
      ? '当前为完全放行。通过 propose_staffing 立即招聘。你负责处理成员提问、审查升级和成员额度受阻。用 pending_decisions 查看事项，用 resolve_decision 裁决，或用 switch_model 换用有额度的模型。遇到不确定事项先核实事实，再在任务约束内自行决策并推进到结果。'
      : '通过 propose_staffing 提出招聘计划，待用户批准后启动岗位。');
    parts.push('派活前约定完成标准和验收证据。对有现成检查脚本的 Git 项目，可在 set_task_contract 里指定最终集成检查。派活写清改动范围、交付物和验收证据。可独立交付的工作并行，依赖上游代码的工作等约定提交进入集成分支再派。');
    parts.push('同一交付的复审可保留审查员上下文，跨独立交付按需另起会话。派活用 refs 指向用户决定与授权。大型交付可用 allowExtraReviewRound 预留一轮修复。若阻断项明显脱离已声明的架构前提，可用 arbitrate_review 说明理由并降级为建议。只在有会话或引擎记录时确认 reset 或压缩，单次用量变化只能报告为观测。收到停滞提示时先检查状态和待批事项。');
  } else {
    if (leadFullAccess) parts.push('主控已开启完全放行。需要澄清时用 ask_user 将问题交给主控裁决。');
    parts.push('协作原则：通过 swarm MCP 工具汇报进展、提交审查或交接；不执行 git commit/push（交付时由内核代提交）。在满足目标与硬约束的前提下自主选择更优设计与实现；若主控建议非硬约束且你有更好方案，直接采用并在交付中简要说明理由。');
    parts.push('按提审所附序号读取相关记录。提交提审或审查结论后用一句话确认即可。测试优先输出结果摘要，完整日志按需读取。');
    parts.push('审查时按 review_verdict 的说明区分阻断项和建议。');
    parts.push('有派活编号和独立 Git 工作树的代码交付：按项目约定准备依赖，完成修改后调用 prepare_delivery_check。用原生工具在返回的工作树运行项目验证，在 submit_for_review 中带上 preparedSeq、实际命令、退出码与关键日志摘录。不在日志中带入凭证。收到 verification_failed 后修复并重新准备、复验。审查员可用提审中的 diffBaseSha 和 reviewedSha 核对范围，并按序号读取同一份验证证据。');
  }
  if (experienceSection) {
    parts.push(experienceSection);
  }
  return parts.join('\n');
}
