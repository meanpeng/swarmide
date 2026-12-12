#!/usr/bin/env node
import { parseRunArgs, UsageError, USAGE } from './headless/args';
import { EXIT_CODES, runHeadless } from './headless/run';

let parsed: ReturnType<typeof parseRunArgs>;
try {
  parsed = parseRunArgs(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof UsageError)) throw err;
  process.stderr.write(`${err.message}\n\n${USAGE}\n`);
  process.exit(64);
}
if (parsed === 'help') {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const abort = new AbortController();
process.on('SIGINT', () => abort.abort());
process.on('SIGTERM', () => abort.abort());

runHeadless(parsed, abort.signal).then(
  (outcome) => process.exit(EXIT_CODES[outcome]),
  (err) => {
    process.stderr.write(`[swarmide-run] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  },
);
