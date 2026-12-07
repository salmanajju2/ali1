import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const { Pool } = require('./node_modules/pg');
const { createMultiDbManager } = require('./multiDb');
const { archiveTransactionsToAiven } = require('./archiveService');

function loadDotEnv() {
  const envPath = path.resolve(__dirname, '..', '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return null;
  return process.argv[idx + 1];
}

async function main() {
  loadDotEnv();
  const primaryUrl = process.env.DATABASE_URL || '';
  const archiveUrls = [process.env.ARCHIVE_DATABASE_URLS, process.env.AIVEN_ARCHIVE_URLS]
    .filter(Boolean)
    .join(',');

  if (!primaryUrl) {
    console.error('❌ DATABASE_URL (Neon) is required.');
    process.exit(1);
  }
  if (!archiveUrls) {
    console.error('❌ ARCHIVE_DATABASE_URLS (your new Aiven PostgreSQL URI) is required in .env.');
    process.exit(1);
  }

  const dryRun = process.argv.includes('--dry-run');
  const month = getArgValue('--month');
  const beforeDateIso = getArgValue('--before');
  const keepMonthsArg = getArgValue('--keep-months');
  const keepMonths = Math.max(1, Number.parseInt(keepMonthsArg || process.env.ARCHIVE_KEEP_MONTHS || '2', 10) || 2);
  const maxArchiveSizeMb = Math.max(0, Number.parseFloat(process.env.ARCHIVE_MAX_SIZE_MB || '850') || 850);

  const dbManager = createMultiDbManager({
    primaryUrl,
    archiveUrls,
    PoolClass: Pool,
  });

  try {
    await dbManager.ensurePrimarySchema();
    const result = await archiveTransactionsToAiven({
      dbManager,
      beforeDateIso,
      month,
      keepMonths,
      dryRun,
      maxArchiveSizeMb,
    });
    console.log('✅ Archive Result:', JSON.stringify(result, null, 2));
  } finally {
    await dbManager.close();
  }
}

main().catch((err) => {
  console.error('❌ Archive failed:', err);
  process.exit(1);
});
