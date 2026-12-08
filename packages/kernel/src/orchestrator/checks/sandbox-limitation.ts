const XCRUN_SANDBOX_RE = /(?:libxcrun\.dylib.*(?:not permitted|sandbox|blocked|failed|cannot)|xcrun:\s*error:.*(?:sandbox|not permitted|dlopen|CommandLineTools|unable to find utility)|dlopen\([^)]*(?:libxcrun|CommandLineTools)[^)]*\))/i;
const LOCALHOST_SANDBOX_RE = /(?:getaddrinfo\s+(?:ENOTFOUND|EAI_[A-Z_]+)\s+localhost\b|\bENOTFOUND\s+localhost\b|\b(?:EACCES|EPERM)\b.*\b(?:127\.0\.0\.1|::1|localhost)\b|\b(?:listen|bind)\s+(?:EACCES|EPERM)\b)/i;
const PTY_SANDBOX_RE = /\bposix_spawnp failed\b[^\n]*(?:\n[ \t]*at\b[^\n]*){0,8}?(?:\bnode-pty\b|\bUnixTerminal\b)/i;
const INDEPENDENT_FAILURE_RE = /(?:\bAssertionError\b|\bERR_ASSERTION\b|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError)\s*:|\berror TS\d{4,5}:|(?:^|\n)\s*(?:→\s*)?expected .+ to (?:deeply )?(?:equal|be|match|contain|include|have|throw)\b)/i;
const GENERIC_MULTI_FAILURE_RE = /(?:\b([2-9]\d*)\s+(?:failing|failed|failures?)\b|\b(?:failed|failures?)\s*[:=]\s*([2-9]\d*)\b)/i;
const STANDALONE_ERROR_HEADER_RE = /^[ \t]*(?:[A-Z]\w*Error|Error)(?:\s*\[([^\]]+)\])?:\s*(.+)$/gm;
const TAP_BOUNDARY_RE = /(?:^|\n)(?:[ \t]*(?:ok|not ok)\b|# (?:Subtest:|tests |suites |pass |fail )|1\.\.\d+)/g;
const GENERIC_FAIL_MARKER_RE = /(?:^|\n)[ \t]*(?:--- FAIL:|FAILED[ \t]+\S|[✗✘✖×][ \t]+\S)/g;
const WORKSPACE_BANNER_RE = /(?:^|\n)(?=> \S[^\n]*\n> )/g;
const SECTION_FAILURE_SIGNAL_RE = /(?:^|\n)(?:npm error\b|[ \t]*not ok\b|✖ failing tests:|ℹ fail [1-9]|# fail [1-9]|[ \t]*FAIL[ \t]+\S|[ \t]*(?:--- FAIL:|FAILED[ \t]+\S|[✗✘✖×][ \t]+\S)|[ \t]*(?:[A-Z]\w*Error|Error)(?:\s*\[[^\]]+\])?:)/m;

const matchesSandboxPattern = (text: string): boolean =>
  XCRUN_SANDBOX_RE.test(text) || LOCALHOST_SANDBOX_RE.test(text) || PTY_SANDBOX_RE.test(text);

const sumMatches = (logs: string, re: RegExp): number => {
  let total = 0;
  for (const m of logs.matchAll(re)) total += Number(m[1]);
  return total;
};

type RunnerVerification = 'none' | 'verified' | 'independent';

function verifyNodeSpecFailures(logs: string): RunnerVerification {
  const totalFailCount = sumMatches(logs, /^ℹ fail (\d+)\b/gm);
  const sections = [...logs.matchAll(/^✖ failing tests:\s*$/gm)];
  if (sections.length === 0 && totalFailCount === 0) return 'none';
  if (sections.length === 0) return 'independent';

  let parsedTotal = 0;
  for (let i = 0; i < sections.length; i++) {
    const start = sections[i]!.index! + sections[i]![0].length;
    const nextStart = i + 1 < sections.length ? sections[i + 1]!.index! : logs.length;
    const rawTail = logs.slice(start, nextStart).replace(/\n(?:npm error|> \S[^\n]*\n> )[\s\S]*$/, '').trim();
    const blocks = rawTail.split(/(?=(?:^|\n)test at [^\n]+\n✖ )/).map((b) => b.trim()).filter(Boolean);
    const parsed = blocks.length > 1 || /^test at /m.test(rawTail)
      ? blocks
      : rawTail.split(/(?=(?:^|\n)✖ )/).map((b) => b.trim()).filter(Boolean);
    if (parsed.length === 0 || parsed.some((b) => !matchesSandboxPattern(b))) return 'independent';
    parsedTotal += parsed.length;
  }
  if (totalFailCount > 0 && parsedTotal < totalFailCount) return 'independent';
  return 'verified';
}

function verifyTapFailures(logs: string): RunnerVerification {
  const totalTapFails = sumMatches(logs, /^# fail (\d+)\b/gm);
  const notOkMatches = [...logs.matchAll(/(?:^|\n)([ \t]*)not ok\b[^\n]*/g)];
  const isTap = /^TAP version \d+/m.test(logs) || totalTapFails > 0 || notOkMatches.length > 0;
  if (!isTap) return 'none';
  if (notOkMatches.length === 0) return totalTapFails > 0 ? 'independent' : 'none';

  const entries: Array<{ indent: number; block: string; subtestWrapper: boolean }> = [];
  for (const m of notOkMatches) {
    const start = m.index! + (m[0].startsWith('\n') ? 1 : 0);
    const lineEnd = start + (m[0].startsWith('\n') ? m[0].length - 1 : m[0].length);
    TAP_BOUNDARY_RE.lastIndex = lineEnd;
    const next = TAP_BOUNDARY_RE.exec(logs);
    const block = logs.slice(start, next ? next.index : logs.length);
    entries.push({
      indent: m[1]!.length,
      block,
      subtestWrapper: /\bfailureType:\s*['"]?subtestsFailed['"]?/.test(block),
    });
  }
  const leaves: typeof entries = [];
  let verifiedWrappers = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx]!;
    if (entry.subtestWrapper && entries.slice(0, idx).some((prev) => !prev.subtestWrapper && prev.indent > entry.indent)) {
      verifiedWrappers += 1;
    } else {
      leaves.push(entry);
    }
  }
  if (leaves.length === 0 || leaves.some((entry) => !matchesSandboxPattern(entry.block))) return 'independent';
  if (totalTapFails > 0 && leaves.length + verifiedWrappers < totalTapFails) return 'independent';
  return 'verified';
}

function verifyVitestFailures(logs: string): RunnerVerification {
  const failHeaders = [...logs.matchAll(/(?:^|\n)\s*FAIL\s+\S[^\n]*/g)];
  const totalFailedTests = sumMatches(logs, /\bTests\s+(\d+)\s+failed\b/g);
  const totalFailedFiles = sumMatches(logs, /\bTest Files\s+(\d+)\s+failed\b/g);
  if (failHeaders.length === 0 && totalFailedTests === 0 && totalFailedFiles === 0) return 'none';
  if (failHeaders.length === 0) return 'independent';
  for (let i = 0; i < failHeaders.length; i++) {
    const start = failHeaders[i]!.index!;
    const end = i + 1 < failHeaders.length ? failHeaders[i + 1]!.index! : logs.length;
    if (!matchesSandboxPattern(logs.slice(start, end))) return 'independent';
  }
  if (totalFailedTests > failHeaders.length || totalFailedFiles > failHeaders.length) return 'independent';
  return 'verified';
}

function hasUnverifiedStandaloneErrors(logs: string): boolean {
  const matches = [...logs.matchAll(STANDALONE_ERROR_HEADER_RE)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (m[1] === 'ERR_TEST_FAILURE') continue;
    const start = m.index!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index! : logs.length;
    const chunk = logs.slice(start, nextStart).split('\n').slice(0, 12).join('\n');
    if (!matchesSandboxPattern(chunk)) return true;
  }
  return false;
}

function hasIndependentFailureInSegment(logs: string): boolean {
  if (INDEPENDENT_FAILURE_RE.test(logs)) return true;
  const spec = verifyNodeSpecFailures(logs);
  const tap = verifyTapFailures(logs);
  const vitest = verifyVitestFailures(logs);
  if (spec === 'independent' || tap === 'independent' || vitest === 'independent') return true;
  if (hasUnverifiedStandaloneErrors(logs)) return true;

  const verifiedByRunner = spec === 'verified' || tap === 'verified' || vitest === 'verified';
  if (!verifiedByRunner) {
    if (GENERIC_MULTI_FAILURE_RE.test(logs)) return true;
    const markers = [...logs.matchAll(GENERIC_FAIL_MARKER_RE)];
    if (markers.length >= 2) {
      for (let i = 0; i < markers.length; i++) {
        const start = markers[i]!.index!;
        const end = i + 1 < markers.length ? markers[i + 1]!.index! : logs.length;
        if (!matchesSandboxPattern(logs.slice(start, end))) return true;
      }
    }
  }
  return false;
}

/** Returns true when logs are truncated, contain an independent failure, or fail across workspaces without sandbox proof. */
function hasIndependentFailure(logs: string): boolean {
  if (logs.startsWith('…（仅保留末尾')) return true;

  const banners = [...logs.matchAll(WORKSPACE_BANNER_RE)];
  if (banners.length >= 2) {
    for (let i = 0; i < banners.length; i++) {
      const start = banners[i]!.index!;
      const end = i + 1 < banners.length ? banners[i + 1]!.index! : logs.length;
      const section = logs.slice(start, end);
      if (!SECTION_FAILURE_SIGNAL_RE.test(section)) continue;
      if (!matchesSandboxPattern(section) || hasIndependentFailureInSegment(section)) return true;
    }
  }
  return hasIndependentFailureInSegment(logs);
}

export function detectSandboxLimitation(logs: string): { sandboxLimited: true; sandboxNotice: string } | null {
  if (!logs || hasIndependentFailure(logs)) return null;
  const reasons: string[] = [];
  if (XCRUN_SANDBOX_RE.test(logs)) reasons.push('隔离沙箱屏蔽了 macOS CommandLineTools / libxcrun（例如用例调用了 git）');
  if (LOCALHOST_SANDBOX_RE.test(logs)) reasons.push('隔离沙箱禁用了网络与 localhost 解析（例如 vitest 或本地端口用例）');
  if (PTY_SANDBOX_RE.test(logs)) reasons.push('隔离沙箱限制了 node-pty 创建伪终端（PTY）');
  if (reasons.length === 0) return null;
  return {
    sandboxLimited: true,
    sandboxNotice: `检测到隔离沙箱环境限制（${reasons.join('；')}），此类失败通常属沙箱限制而非代码回归；可用 filter 参数定向复跑无沙箱依赖的用例，或结合源码与作者验证日志综合判断。`,
  };
}
