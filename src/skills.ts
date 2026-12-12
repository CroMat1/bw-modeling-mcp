/**
 * Skills served over MCP: the official extension `io.modelcontextprotocol/skills` (SEP-2640).
 *
 * A skill is a directory under `skills/` with a `SKILL.md` (YAML frontmatter with `name` and
 * `description`, `name` equal to the directory name) and optional supporting files. Every file is
 * a resource `skill://<name>/<path>`, read with `resources/read`. Two extension methods describe
 * the skills: `skills/list` and `skills/get`, whose entries carry the frontmatter and the complete
 * manifest of the files (URI, `sha256:` digest and byte size of the bytes served).
 *
 * The files are also listed by `resources/list`, so a client that does not implement the
 * extension (Claude Code, among others, as of November 2026) reads them as ordinary resources.
 *
 * Limits of this implementation, against the extension's protocol revision (2026-07-28):
 * - the SDK speaks protocol 2025-11-25: the declaration goes in the `initialize` capabilities, as
 *   the SDK's `extensions` field allows, not in a `server/discover` answer;
 * - `resources/directory/read` is not implemented, so `directoryRead` is not declared;
 * - one page: `skills/list` never returns `nextCursor`, and a cursor is refused as invalid.
 *
 * The skills are read once per process from the package (`BW_SKILLS_DIR` points elsewhere,
 * `BW_SKILLS=off` serves none). A skill that breaks a rule is left out with a line on stderr.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
export const SKILL_TTL_MS = 300_000;
export const MAX_FILES_PER_SKILL = 512;
export const MAX_BYTES_PER_SKILL = 16 * 1024 * 1024;

export interface SkillFile {
  /** Path inside the skill, with forward slashes. */
  rel: string;
  uri: string;
  digest: string;
  size: number;
  mimeType: string;
  bytes: Buffer;
}

export interface Skill {
  name: string;
  uri: string;
  frontmatter: Record<string, string>;
  files: SkillFile[];
}

/** Agent Skills naming: lower case letters, digits and single hyphens, at most 64 characters. */
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function skillsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|false|0|none)$/i.test((env.BW_SKILLS ?? '').trim());
}

export function skillsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.BW_SKILLS_DIR ?? '').trim();
  if (override) return path.resolve(override);
  // dist/skills.js → <package>/skills
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
}

/**
 * The frontmatter of a SKILL.md: the block between the first two `---` lines, as flat
 * `key: value` pairs (plain, single- or double-quoted). Anything richer — nested maps, lists,
 * block scalars — is refused, since the entry has to carry the frontmatter unchanged and a
 * partial parse would not.
 */
export function parseFrontmatter(text: string): Record<string, string> {
  const t = text.replace(/^﻿/, '');
  const m = t.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) throw new Error('SKILL.md must begin with YAML frontmatter between "---" lines');
  const out: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) throw new Error(`unsupported frontmatter line: "${line.slice(0, 60)}" (only flat key: value pairs)`);
    let value = kv[2].trim();
    if (/^[>|[{&*!]/.test(value) || value === '') {
      throw new Error(`frontmatter key "${kv[1]}": only plain or quoted single-line values are supported`);
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else if (/: | #/.test(value)) {
      throw new Error(`frontmatter key "${kv[1]}": a plain value with ": " or " #" is not valid YAML; quote it`);
    }
    if (kv[1] in out) throw new Error(`frontmatter key "${kv[1]}" appears twice`);
    out[kv[1]] = value;
  }
  return out;
}

const MIME: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.csv': 'text/csv',
  '.py': 'text/x-python',
  '.sql': 'application/sql',
};

export function mimeTypeOf(rel: string): string {
  return MIME[path.extname(rel).toLowerCase()] ?? 'application/octet-stream';
}

function walk(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, child));
    else if (entry.isFile()) out.push(child);
  }
  return out.sort();
}

export function digestOf(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** One skill directory, validated. Throws with the reason when it breaks a rule. */
export function loadSkill(dir: string): Skill {
  const name = path.basename(dir);
  if (!NAME_RE.test(name) || name.length > 64) throw new Error(`directory name "${name}" is not a valid skill name`);
  const skillMd = path.join(dir, 'SKILL.md');
  // lstat, not stat: a link would serve the frontmatter of a file outside the skill, and the
  // manifest (walk keeps regular files only) would not list it. The whole skill is left out.
  const st = lstatSync(skillMd, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error('SKILL.md is a symbolic link');
  if (!st?.isFile()) throw new Error('no SKILL.md');
  const frontmatter = parseFrontmatter(readFileSync(skillMd, 'utf-8'));
  if (frontmatter.name !== name) throw new Error(`frontmatter name "${frontmatter.name ?? ''}" is not the directory name "${name}"`);
  if (!frontmatter.description || frontmatter.description.length > 1024) throw new Error('description is required, at most 1024 characters');

  const rels = walk(dir);
  if (rels.length > MAX_FILES_PER_SKILL) throw new Error(`${rels.length} files, more than ${MAX_FILES_PER_SKILL}`);
  const files = rels.map((rel): SkillFile => {
    if (!/^[A-Za-z0-9._/-]+$/.test(rel)) throw new Error(`file name "${rel}" has characters a URI path would need to escape`);
    const bytes = readFileSync(path.join(dir, ...rel.split('/')));
    return { rel, uri: `skill://${name}/${rel}`, digest: digestOf(bytes), size: bytes.length, mimeType: mimeTypeOf(rel), bytes };
  });
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > MAX_BYTES_PER_SKILL) throw new Error(`${total} bytes, more than ${MAX_BYTES_PER_SKILL}`);
  return { name, uri: `skill://${name}/SKILL.md`, frontmatter, files };
}

/** Every valid skill under `root`, in name order. Invalid ones are reported on stderr and left out. */
export function loadSkills(root: string, warn: (msg: string) => void = (m) => process.stderr.write(`[bw-modeling-mcp] ${m}\n`)): Skill[] {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      skills.push(loadSkill(path.join(root, entry.name)));
    } catch (err) {
      warn(`skill "${entry.name}" not served: ${(err as Error).message}`);
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

let cached: Skill[] | undefined;

/** The skills this process serves. */
export function servedSkills(): Skill[] {
  if (!skillsEnabled()) return [];
  cached ??= loadSkills(skillsDir());
  return cached;
}

/** The entry of skills/list and skills/get. */
export function skillEntry(skill: Skill): Record<string, unknown> {
  return {
    uri: skill.uri,
    frontmatter: { ...skill.frontmatter },
    resources: skill.files.map((f) => ({ uri: f.uri, digest: f.digest, size: f.size })),
  };
}

const cacheFields = { resultType: 'complete', ttlMs: SKILL_TTL_MS, cacheScope: 'public' } as const;

/** Raised for a request about something this server does not serve: JSON-RPC -32602. */
export class InvalidSkillParams extends Error {}

export function listSkillsResult(skills: Skill[], cursor?: unknown): Record<string, unknown> {
  if (cursor !== undefined && cursor !== null) throw new InvalidSkillParams('invalid cursor: skills/list returns a single page');
  return { ...cacheFields, skills: skills.map(skillEntry) };
}

export function getSkillResult(skills: Skill[], uri: unknown): Record<string, unknown> {
  const skill = typeof uri === 'string' ? skills.find((s) => s.uri === uri) : undefined;
  if (!skill) throw new InvalidSkillParams(`not a served skill: ${typeof uri === 'string' ? uri : '(no uri)'}`);
  return { ...cacheFields, skill: skillEntry(skill) };
}

/** Every file of every skill as an ordinary resource, for clients without the extension. */
export function skillResources(skills: Skill[]): Array<Record<string, unknown>> {
  return skills.flatMap((s) =>
    s.files.map((f) => ({
      uri: f.uri,
      name: f.rel === 'SKILL.md' ? s.name : `${s.name}/${f.rel}`,
      ...(f.rel === 'SKILL.md' ? { description: s.frontmatter.description } : {}),
      mimeType: f.mimeType,
      size: f.size,
    })),
  );
}

function isUtf8Text(bytes: Buffer): boolean {
  const text = bytes.toString('utf-8');
  return Buffer.from(text, 'utf-8').equals(bytes);
}

/** The contents of one skill file, byte for byte what the manifest describes. */
export function readSkillResource(skills: Skill[], uri: unknown): Record<string, unknown> {
  const file = typeof uri === 'string' ? skills.flatMap((s) => s.files).find((f) => f.uri === uri) : undefined;
  if (!file) throw new InvalidSkillParams(`not a served skill file: ${typeof uri === 'string' ? uri : '(no uri)'}`);
  const content = isUtf8Text(file.bytes) && !file.mimeType.startsWith('application/octet')
    ? { uri: file.uri, mimeType: file.mimeType, text: file.bytes.toString('utf-8') }
    : { uri: file.uri, mimeType: file.mimeType, blob: file.bytes.toString('base64') };
  return { ...cacheFields, contents: [content] };
}

/** One paragraph for the server instructions: where the skills are, for clients without the extension. */
export function skillsInstructions(skills: Skill[]): string[] {
  if (skills.length === 0) return [];
  return [
    '',
    'Skills (methods for recurring tasks) are served as MCP resources; read the SKILL.md with resources/read',
    'before the task, and its supporting files when it names them:',
    ...skills.map((s) => `- ${s.uri}: ${s.frontmatter.description}`),
  ];
}
