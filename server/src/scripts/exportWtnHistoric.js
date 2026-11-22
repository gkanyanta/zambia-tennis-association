/**
 * Write the WTN historic files: exports/wtn/players.csv, matches.csv and
 * report.txt. Read-only against the database.
 *
 *   node src/scripts/exportWtnHistoric.js [--since 2024-01-01]
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { connectDatabase } from '../config/database.js';
import { buildHistoricExport, HISTORIC_SINCE } from '../services/wtn/historic.js';

const sinceArg = process.argv.indexOf('--since');
const since = sinceArg > -1 ? new Date(`${process.argv[sinceArg + 1]}T00:00:00Z`) : HISTORIC_SINCE;

const run = async () => {
  await connectDatabase();
  const out = await buildHistoricExport({ since });
  const dir = path.resolve(__dirname, '../../exports/wtn');
  fs.mkdirSync(dir, { recursive: true });
  // BOM so Excel opens accented names correctly, matching the templates WTN sent
  fs.writeFileSync(path.join(dir, 'players.csv'), '﻿' + out.playersCsv);
  fs.writeFileSync(path.join(dir, 'matches.csv'), '﻿' + out.matchesCsv);
  fs.writeFileSync(path.join(dir, 'report.txt'), out.report);
  console.log(out.counts);
  console.log(`Written to ${dir}`);
  await mongoose.disconnect();
};

run().catch((err) => { console.error(err); process.exit(1); });
