// Sandbox entrypoint for predicted-stocks-week-01 (Node 22, stdlib only).
// Copies PREDICTED.json from beside this script (never from the cwd)
// to /output/PREDICTED.json. The live bot runs outside the sandbox
// from node/bot.mjs; this entrypoint needs no network and no secrets.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const sourceDir = process.env.MAKEFUN_BOT_DIR ?? scriptDir;
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(sourceDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${sourceDir}: ${(err as Error).message}`);
  process.exit(1);
}
