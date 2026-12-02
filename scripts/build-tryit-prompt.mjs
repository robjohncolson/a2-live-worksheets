#!/usr/bin/env node
// Generates a ready-to-paste Gemini Web App prompt filled with Try-It answer keys from LaTeX / packet map.
// Usage:
//   node scripts/build-tryit-prompt.mjs --lesson 2-1 --section C --date 2026-12-04 [--album "..."] [--tex PATH] [--out PATH]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeSection, todayNY } from '../lib/a2-gradebook-store.mjs';
import { buildFilledGeminiPrompt, extractTryItsFromLatex } from '../lib/a2-tryit-import.mjs';
import { parseFlags } from './a2-gradebook.mjs';

export function runCli(argv = process.argv.slice(2)) {
  const flags = parseFlags(argv);
  if (!flags.lesson || !flags.section || flags.help) {
    console.log('Usage: node scripts/build-tryit-prompt.mjs --lesson 2-1 --section C|D|G [--date YYYY-MM-DD] [--album "..."] [--tex PATH] [--packet-map PATH] [--out PATH]');
    return { ok: true };
  }

  const lesson = String(flags.lesson).trim();
  const section = normalizeSection(flags.section);
  const quizDate = typeof flags.date === 'string' ? flags.date : todayNY();
  const album = typeof flags.album === 'string' ? flags.album : '';

  const packetMapPath = flags['packet-map'] || resolve(`data/packet-maps/${lesson}.json`);
  const texPath = flags.tex || resolve(`../Lesson_planning/a2_${lesson}_fast.tex`);

  let tryIts = [];
  if (existsSync(packetMapPath)) {
    const pmap = JSON.parse(readFileSync(packetMapPath, 'utf8'));
    tryIts = (pmap.tryIts || []).map((t) => ({
      n: t.n,
      title: t.title,
      answers: [t.answerKey, t.rubricNotes].filter(Boolean),
    }));
  } else if (existsSync(texPath)) {
    tryIts = extractTryItsFromLatex(readFileSync(texPath, 'utf8')).tryIts;
  }

  const prompt = buildFilledGeminiPrompt({ section, lesson, quizDate, album, tryIts });
  const outPath = flags.out || resolve(`roster-local/grading/prompts/${quizDate}-Period${section}-${lesson}.md`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, prompt, 'utf8');

  console.log(JSON.stringify({ ok: true, outPath, lesson, section, quizDate, tryItCount: tryIts.length }));
  return { ok: true, outPath, prompt, tryIts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`build-tryit-prompt: ${err.message}`);
    process.exit(1);
  }
}
