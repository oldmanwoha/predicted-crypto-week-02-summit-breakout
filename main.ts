// Offline make.fun entrypoint: copy the signed bind file byte-for-byte.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const source = join(process.env.MAKEFUN_BOT_DIR ?? '/bot', 'PREDICTED.json');
const targetDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(targetDir, { recursive: true });
try {
  copyFileSync(source, join(targetDir, 'PREDICTED.json'));
} catch {
  console.error('PREDICTED.json copy failed; provide a bind receipt at the bot root.');
  process.exitCode = 1;
}
