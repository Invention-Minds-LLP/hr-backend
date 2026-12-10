// ─────────────────────────────────────────────────────────────────────────────
//  H1 — give files uploaded before the phase-2 fix unguessable names.
//
//  Old uploads were stored under time-stamp / employee-code names and are served
//  publicly at /uploads/<folder>/<name>, so they can be guessed. New uploads
//  already get "<ms>_<16 hex>.<ext>" names (lib/fileStorage.ts). This script
//  renames the old ones the same way and rewrites every database value that
//  points at them.
//
//  Steps (each is a separate run; nothing changes without --apply):
//
//   1. DRY RUN (default)     plan only — writes <out>/rename-plan.json
//        npx ts-node --transpile-only src/scripts/rename-legacy-uploads.ts
//
//   2. --apply               copy each file to its new name (old file KEPT),
//                            then update the database rows. Every step is
//                            appended to <out>/rename-journal.jsonl first.
//
//   3. check the app (photos, résumés, BGV, documents open), then
//      --delete-old          remove the old, guessable copies listed in the journal
//
//   Undo at any point before --delete-old:
//      --undo                restore every row to its old value, delete the new copies
//
//  Options: --out <dir> (default ./legacy-upload-rename), --limit <n> (apply to
//  the first n files only, for a trial run).
//
//  How references are found: every char/varchar/text/json column of every
//  table is scanned. A value refers to a file when it contains "<folder>/<name>"
//  (also URL-encoded). In columns that hold such paths, a bare "<name>" also
//  counts, unless that name exists in more than one folder (then the file is
//  skipped and reported). Tables that are logs / audit trails are reported but
//  never rewritten (their old links simply stop working).
//
//  Run it on the server, against the production uploads folder and database
//  (UPLOADS_DIR + DATABASE_URL from the backend's env). Take a DB backup first.
// ─────────────────────────────────────────────────────────────────────────────

import "dotenv/config";
import fs from "fs";
import path from "path";
import { prisma } from "../lib/prisma";
import { UPLOADS_DIR, uniqueUploadName } from "../lib/fileStorage";

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const MODE = flag("--undo") ? "undo" : flag("--delete-old") ? "delete-old" : flag("--apply") ? "apply" : "dry-run";
const OUT = path.resolve(opt("--out") || "legacy-upload-rename");
const LIMIT = Number(opt("--limit") || 0);
const PLAN_FILE = path.join(OUT, "rename-plan.json");
const JOURNAL = path.join(OUT, "rename-journal.jsonl");

const RANDOM_NAME = /^\d{13}_[0-9a-f]{16}(\.[a-z0-9]{1,8})?$/;
const LOG_TABLE = /(log|history|audit|trail)$|^_prisma/i;
const TEXT_TYPES = new Set(["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "json"]);

type FileEntry = { sub: string; folder: string; name: string; newName: string; newSub: string };
type Column = { table: string; column: string; pk: string; isJson: boolean };
type RowChange = { table: string; pk: string; pkValue: string; column: string; isJson: boolean; before: string; after: string };
type Plan = {
  createdAt: string; uploadsDir: string;
  files: (FileEntry & { refs: number })[];
  rows: RowChange[];
  skipped: { sub: string; reason: string }[];
  unreferenced: string[];
  logTableRefs: { table: string; column: string; rows: number }[];
};

const q = (id: string) => "`" + id.replace(/`/g, "``") + "`";

// ── files ────────────────────────────────────────────────────────────────────
function listUploads(): { sub: string; folder: string; name: string }[] {
  const out: { sub: string; folder: string; name: string }[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const sub = path.relative(UPLOADS_DIR, full).split(path.sep).join("/");
        out.push({ sub, folder: path.posix.dirname(sub), name: e.name });
      }
    }
  };
  walk(UPLOADS_DIR);
  return out;
}

// ── database scan ────────────────────────────────────────────────────────────
async function textColumns(): Promise<{ cols: Column[]; noPk: string[] }> {
  const rows: any[] = await prisma.$queryRawUnsafe(
    `SELECT c.TABLE_NAME t, c.COLUMN_NAME c, c.DATA_TYPE d
       FROM information_schema.COLUMNS c
       JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
      WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'`
  );
  const pks: any[] = await prisma.$queryRawUnsafe(
    `SELECT TABLE_NAME t, GROUP_CONCAT(COLUMN_NAME) c
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY'
      GROUP BY TABLE_NAME`
  );
  const pkOf = new Map<string, string>(pks.map((p) => [String(p.t), String(p.c)]));
  const cols: Column[] = [];
  const noPk = new Set<string>();
  for (const r of rows) {
    const d = String(r.d).toLowerCase();
    if (!TEXT_TYPES.has(d)) continue;
    const pk = pkOf.get(String(r.t));
    if (!pk || pk.includes(",")) { noPk.add(String(r.t)); continue; }
    if (String(r.c) === pk) continue;
    cols.push({ table: String(r.t), column: String(r.c), pk, isJson: d === "json" });
  }
  return { cols, noPk: [...noPk] };
}

/** Rows of a column that could mention an upload (cheap SQL pre-filter). */
async function candidateValues(col: Column, extRegex: string): Promise<{ pkValue: string; value: string }[]> {
  const expr = col.isJson ? `CAST(${q(col.column)} AS CHAR)` : q(col.column);
  const rows: any[] = await prisma.$queryRawUnsafe(
    `SELECT ${q(col.pk)} AS pk, ${expr} AS v FROM ${q(col.table)}
      WHERE ${expr} LIKE '%/uploads/%' OR ${expr} LIKE '%public_html%' OR ${expr} REGEXP ?`,
    extRegex
  );
  return rows.filter((r) => r.v != null).map((r) => ({ pkValue: String(r.pk), value: String(r.v) }));
}

// ── matching ─────────────────────────────────────────────────────────────────
const BEFORE_OK = /[\s/\\"'`,;[(=:]/;
const AFTER_BAD = /[A-Za-z0-9_.\-]/;

/** Replaces `needle` with `repl` where it stands as a whole path segment. */
export function replaceBounded(value: string, needle: string, repl: string): { out: string; n: number } {
  let n = 0;
  let out = "";
  let from = 0;
  for (;;) {
    const i = value.indexOf(needle, from);
    if (i < 0) break;
    const before = i === 0 ? "" : value[i - 1];
    const after = value[i + needle.length] ?? "";
    if ((before === "" || BEFORE_OK.test(before)) && (after === "" || !AFTER_BAD.test(after))) {
      out += value.slice(from, i) + repl;
      n++;
    } else {
      out += value.slice(from, i + needle.length);
    }
    from = i + needle.length;
  }
  return { out: out + value.slice(from), n };
}

function variants(s: string): string[] {
  const enc = s.split("/").map(encodeURIComponent).join("/");
  return enc === s ? [s] : [s, enc];
}

// ── dry run → plan ───────────────────────────────────────────────────────────
async function buildPlan(): Promise<Plan> {
  const all = listUploads();
  const nameCount = new Map<string, number>();
  for (const f of all) nameCount.set(f.name, (nameCount.get(f.name) || 0) + 1);

  const skipped: Plan["skipped"] = [];
  const files: FileEntry[] = [];
  for (const f of all) {
    if (RANDOM_NAME.test(f.name)) continue; // already unguessable
    if (f.name.startsWith(".")) { skipped.push({ sub: f.sub, reason: "hidden file" }); continue; }
    const newName = uniqueUploadName(f.name);
    files.push({ ...f, newName, newSub: f.folder === "." ? newName : `${f.folder}/${newName}` });
  }
  console.log(`Uploads: ${all.length} files, ${files.length} with guessable names.`);

  const exts = [...new Set(files.map((f) => path.extname(f.name).slice(1).toLowerCase()).filter((e) => /^[a-z0-9]{1,8}$/.test(e)))];
  const extRegex = exts.length ? `\\.(${exts.join("|")})` : "\\.(pdf|png|jpe?g)";

  const { cols, noPk } = await textColumns();
  if (noPk.length) console.log(`Tables skipped (no single-column primary key): ${noPk.join(", ")}`);

  const refs = new Map<string, number>(files.map((f) => [f.sub, 0]));
  const bareBlocked = new Set<string>(); // files with bare-name refs we can't resolve
  const rows: RowChange[] = [];
  const logTableRefs: Plan["logTableRefs"] = [];

  for (const col of cols) {
    const values = await candidateValues(col, extRegex);
    if (!values.length) continue;

    // Pass 1: full "<folder>/<name>" matches — also marks this as a file column.
    const isLog = LOG_TABLE.test(col.table);
    let colHasPaths = false;
    const changed = new Map<string, { before: string; after: string }>();
    for (const { pkValue, value } of values) {
      let v = value;
      for (const f of files) {
        if (!value.includes(f.name) && !value.includes(encodeURIComponent(f.name))) continue;
        for (const needle of variants(f.sub)) {
          const r = replaceBounded(v, needle, needle === f.sub ? f.newSub : f.newSub.split("/").map(encodeURIComponent).join("/"));
          if (r.n) { v = r.out; colHasPaths = true; refs.set(f.sub, (refs.get(f.sub) || 0) + r.n); }
        }
      }
      if (v !== value) changed.set(pkValue, { before: value, after: v });
    }

    // Pass 2: bare "<name>" in columns that hold file paths.
    if (colHasPaths || values.some((x) => x.value.includes("/uploads/"))) {
      for (const { pkValue, value } of values) {
        const cur = changed.get(pkValue)?.after ?? value;
        let v = cur;
        for (const f of files) {
          if (!v.includes(f.name)) continue;
          const probe = replaceBounded(v, f.name, f.newName);
          if (!probe.n) continue;
          if ((nameCount.get(f.name) || 0) > 1) { bareBlocked.add(f.sub); continue; }
          v = probe.out;
          refs.set(f.sub, (refs.get(f.sub) || 0) + probe.n);
        }
        if (v !== cur) changed.set(pkValue, { before: value, after: v });
      }
    }

    if (!changed.size) continue;
    if (isLog) { logTableRefs.push({ table: col.table, column: col.column, rows: changed.size }); continue; }
    for (const [pkValue, c] of changed) {
      rows.push({ table: col.table, pk: col.pk, pkValue, column: col.column, isJson: col.isJson, before: c.before, after: c.after });
    }
    console.log(`  ${col.table}.${col.column}: ${changed.size} row(s)`);
  }

  // A file with an ambiguous bare-name reference keeps its name (we couldn't
  // rewrite every pointer to it). Drop its row edits too.
  const blocked = new Set(bareBlocked);
  for (const sub of blocked) skipped.push({ sub, reason: "same file name exists in another folder and is referenced by bare name" });
  const keep = files.filter((f) => !blocked.has(f.sub));
  const blockedNames = files.filter((f) => blocked.has(f.sub));
  const finalRows = rows
    .map((r) => {
      let after = r.after;
      for (const f of blockedNames) {
        after = after.split(f.newSub).join(f.sub).split(f.newName).join(f.name);
      }
      return { ...r, after };
    })
    .filter((r) => r.after !== r.before);

  return {
    createdAt: new Date().toISOString(),
    uploadsDir: UPLOADS_DIR,
    files: keep.map((f) => ({ ...f, refs: refs.get(f.sub) || 0 })),
    rows: finalRows,
    skipped,
    unreferenced: keep.filter((f) => !refs.get(f.sub)).map((f) => f.sub),
    logTableRefs,
  };
}

// ── apply / delete-old / undo ────────────────────────────────────────────────
function journal(entry: object) {
  fs.appendFileSync(JOURNAL, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}
function readJournal(): any[] {
  if (!fs.existsSync(JOURNAL)) throw new Error(`No journal at ${JOURNAL}`);
  return fs.readFileSync(JOURNAL, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const abs = (sub: string) => {
  const p = path.resolve(UPLOADS_DIR, sub);
  if (!p.startsWith(path.resolve(UPLOADS_DIR) + path.sep)) throw new Error(`Path outside uploads: ${sub}`);
  return p;
};

async function updateRow(r: RowChange, from: string, to: string): Promise<number> {
  const set = r.isJson ? `CAST(? AS JSON)` : `?`;
  const cur = r.isJson ? `CAST(${q(r.column)} AS CHAR)` : q(r.column);
  return prisma.$executeRawUnsafe(
    `UPDATE ${q(r.table)} SET ${q(r.column)} = ${set} WHERE ${q(r.pk)} = ? AND ${cur} = ?`,
    to, r.pkValue, from
  );
}

async function apply(plan: Plan) {
  if (fs.existsSync(JOURNAL)) throw new Error(`A journal already exists at ${JOURNAL}. Undo or move it before applying again.`);
  const files = LIMIT ? plan.files.slice(0, LIMIT) : plan.files;
  const subs = new Set(files.map((f) => f.sub));
  const rows = plan.rows.filter((r) => !LIMIT || files.some((f) => r.after.includes(f.newName)));
  if (LIMIT) {
    // With --limit, only edit rows whose every new name belongs to the chosen files.
    const others = plan.files.filter((f) => !subs.has(f.sub));
    for (const r of rows) for (const f of others) {
      r.after = r.after.split(f.newSub).join(f.sub).split(f.newName).join(f.name);
    }
  }

  // 1. Copy (never overwrite); old file stays until --delete-old.
  let copied = 0;
  for (const f of files) {
    const from = abs(f.sub);
    const to = abs(f.newSub);
    if (!fs.existsSync(from)) { journal({ type: "missing", sub: f.sub }); continue; }
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    journal({ type: "copy", from: f.sub, to: f.newSub });
    copied++;
  }
  console.log(`Copied ${copied} file(s) to new names.`);

  // 2. Rows — only if still unchanged since the plan was made.
  let updated = 0, stale = 0;
  for (const r of rows) {
    if (r.after === r.before) continue;
    const n = await updateRow(r, r.before, r.after);
    if (n === 1) { journal({ type: "row", ...r }); updated++; }
    else { journal({ type: "stale", table: r.table, pkValue: r.pkValue, column: r.column }); stale++; }
  }
  console.log(`Updated ${updated} row(s).${stale ? ` ${stale} row(s) changed since the dry run and were left alone (see journal "stale").` : ""}`);
  console.log(`Old files are still in place. Check the app, then run with --delete-old (or --undo).`);
}

async function deleteOld() {
  const entries = readJournal();
  let n = 0;
  for (const e of entries.filter((x) => x.type === "copy")) {
    const oldP = abs(e.from);
    if (fs.existsSync(abs(e.to)) && fs.existsSync(oldP)) { fs.unlinkSync(oldP); n++; }
  }
  journal({ type: "deleted-old", count: n });
  console.log(`Deleted ${n} old file(s). Undo is no longer possible for the files; the journal still records every change.`);
}

async function undo() {
  const entries = readJournal();
  if (entries.some((e) => e.type === "deleted-old")) throw new Error("Old files were already deleted; undo would leave rows pointing at missing files.");
  let rows = 0, conflicts = 0;
  for (const e of entries.filter((x) => x.type === "row").reverse()) {
    const n = await updateRow(e, e.after, e.before);
    if (n === 1) rows++; else conflicts++;
  }
  let files = 0;
  for (const e of entries.filter((x) => x.type === "copy")) {
    if (fs.existsSync(abs(e.from)) && fs.existsSync(abs(e.to))) { fs.unlinkSync(abs(e.to)); files++; }
  }
  fs.renameSync(JOURNAL, JOURNAL + `.undone-${Date.now()}`);
  console.log(`Restored ${rows} row(s), removed ${files} new copies.${conflicts ? ` ${conflicts} row(s) had changed since and were left as they are.` : ""}`);
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log(`Mode: ${MODE}   uploads: ${UPLOADS_DIR}   output: ${OUT}\n`);
  fs.mkdirSync(OUT, { recursive: true });

  if (MODE === "dry-run") {
    const plan = await buildPlan();
    fs.writeFileSync(PLAN_FILE, JSON.stringify(plan, null, 2));
    console.log(`\nPlan written to ${PLAN_FILE}`);
    console.log(`  files to rename:       ${plan.files.length}`);
    console.log(`  database rows to edit: ${plan.rows.length}`);
    console.log(`  files with no DB reference (renamed anyway): ${plan.unreferenced.length}`);
    console.log(`  skipped files:         ${plan.skipped.length}`);
    for (const l of plan.logTableRefs) console.log(`  log table, not edited: ${l.table}.${l.column} (${l.rows} rows)`);
    console.log(`\nReview the plan, take a database backup, then run again with --apply.`);
  } else if (MODE === "apply") {
    if (!fs.existsSync(PLAN_FILE)) throw new Error(`Run the dry run first (no plan at ${PLAN_FILE}).`);
    await apply(JSON.parse(fs.readFileSync(PLAN_FILE, "utf8")));
  } else if (MODE === "delete-old") {
    await deleteOld();
  } else {
    await undo();
  }
}

export { RANDOM_NAME };

if (require.main === module) {
  main()
    .catch((e) => { console.error(e?.message || e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
