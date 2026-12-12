// Skill servite via MCP (estensione io.modelcontextprotocol/skills, SEP-2640), offline: nessun
// contatto con SAP, le skill vengono dalla cartella skills/ del pacchetto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SKILLS_EXTENSION, loadSkill, loadSkills, parseFrontmatter, skillsDir } from '../dist/skills.js';
import { probe } from './helpers/stdio-probe.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sha = (buf) => `sha256:${createHash('sha256').update(buf).digest('hex')}`;

test('cartella skills del pacchetto: due skill valide, nome = cartella, description breve', () => {
  assert.equal(skillsDir({}), path.join(root, 'skills'));
  const warnings = [];
  const skills = loadSkills(skillsDir({}), (m) => warnings.push(m));
  assert.deepEqual(warnings, []);
  assert.deepEqual(skills.map((s) => s.name), ['bw-dtp-simulation-golden', 'bw-query-with-variables']);
  for (const s of skills) {
    assert.equal(s.frontmatter.name, s.name);
    assert.ok(s.frontmatter.description.length > 0 && s.frontmatter.description.length <= 300, s.name);
    assert.equal(s.uri, `skill://${s.name}/SKILL.md`);
    assert.ok(s.files.some((f) => f.rel === 'SKILL.md'));
  }
});

test('frontmatter: coppie piatte, valori quotati, il resto rifiutato', () => {
  assert.deepEqual(parseFrontmatter('---\nname: a-b\ndescription: "x: y"\n---\nbody'), { name: 'a-b', description: 'x: y' });
  assert.deepEqual(parseFrontmatter('---\r\nname: a\r\ndescription: d\r\n---\r\n'), { name: 'a', description: 'd' });
  assert.throws(() => parseFrontmatter('no frontmatter'), /frontmatter/);
  assert.throws(() => parseFrontmatter('---\nname: a\ndescription: >\n  folded\n---\n'), /single-line/);
  assert.throws(() => parseFrontmatter('---\nname: a\ndescription: x: y\n---\n'), /quote it/);
  assert.throws(() => parseFrontmatter('---\nname: a\nname: b\n---\n'), /twice/);
});

test('regole della skill: nome come la cartella, SKILL.md presente, nomi di file puliti', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'skills-'));
  try {
    const mk = (dir, files) => {
      mkdirSync(path.join(tmp, dir), { recursive: true });
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(tmp, dir, rel)), { recursive: true });
        writeFileSync(path.join(tmp, dir, rel), text);
      }
    };
    mk('good-one', { 'SKILL.md': '---\nname: good-one\ndescription: d\n---\n', 'refs/a.md': 'A\n' });
    mk('wrong-name', { 'SKILL.md': '---\nname: other\ndescription: d\n---\n' });
    mk('Bad_Dir', { 'SKILL.md': '---\nname: Bad_Dir\ndescription: d\n---\n' });
    mk('no-skill-md', { 'README.md': 'x' });
    mk('bad-file', { 'SKILL.md': '---\nname: bad-file\ndescription: d\n---\n', 'a b.md': 'x' });
    const warnings = [];
    const skills = loadSkills(tmp, (m) => warnings.push(m));
    assert.deepEqual(skills.map((s) => s.name), ['good-one']);
    assert.equal(warnings.length, 4, warnings.join('\n'));
    const good = loadSkill(path.join(tmp, 'good-one'));
    assert.deepEqual(good.files.map((f) => f.uri), ['skill://good-one/SKILL.md', 'skill://good-one/refs/a.md']);
    assert.equal(good.files[1].digest, sha(Buffer.from('A\n')));
    assert.equal(good.files[1].size, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('SKILL.md link simbolico: la skill e\' esclusa intera, il frontmatter del bersaglio non si legge', (t) => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'skills-link-'));
  try {
    const outside = path.join(tmp, 'outside.md');
    writeFileSync(outside, '---\nname: linked\ndescription: d\n---\n');
    mkdirSync(path.join(tmp, 'root', 'linked'), { recursive: true });
    try {
      symlinkSync(outside, path.join(tmp, 'root', 'linked', 'SKILL.md'), 'file');
    } catch (err) {
      t.skip(`link simbolici non creabili qui (${err.code})`);
      return;
    }
    const warnings = [];
    assert.deepEqual(loadSkills(path.join(tmp, 'root'), (m) => warnings.push(m)), []);
    assert.match(warnings.join('\n'), /symbolic link/);
    assert.throws(() => loadSkill(path.join(tmp, 'root', 'linked')), /symbolic link/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** Il server via stdio con le chiamate dell'estensione e delle risorse. */
const SKILL_CALLS = [
  { method: 'skills/list', params: {} },
  { method: 'skills/get', params: { uri: 'skill://bw-query-with-variables/SKILL.md' } },
  { method: 'skills/get', params: { uri: 'skill://nope/SKILL.md' } },
  { method: 'resources/list', params: {} },
  { method: 'resources/read', params: { uri: 'skill://nope/SKILL.md' } },
  { method: 'skills/list', params: { cursor: 'x' } },
];

test('stdio: capability dell\'estensione, skills/list, skills/get, errori -32602', async () => {
  const { init, results } = await probe({}, SKILL_CALLS);
  assert.deepEqual(init.capabilities.extensions, { [SKILLS_EXTENSION]: {} });
  assert.ok(init.capabilities.resources);
  assert.ok(init.capabilities.tools);
  assert.match(init.instructions, /skill:\/\/bw-dtp-simulation-golden\/SKILL\.md/);

  const [list, get, getMissing, resList, readMissing, badCursor] = results;
  assert.equal(list.result.resultType, 'complete');
  assert.equal(typeof list.result.ttlMs, 'number');
  assert.equal(list.result.cacheScope, 'public');
  assert.equal(list.result.nextCursor, undefined);
  assert.equal(list.result.skills.length, 2);
  for (const entry of list.result.skills) {
    assert.deepEqual(Object.keys(entry).sort(), ['frontmatter', 'resources', 'uri']);
    assert.ok(Array.isArray(entry.resources));
    assert.ok(entry.resources.some((r) => r.uri === entry.uri), 'il manifest include SKILL.md');
    for (const r of entry.resources) assert.match(r.digest, /^sha256:[0-9a-f]{64}$/);
  }
  assert.equal(get.result.skill.uri, 'skill://bw-query-with-variables/SKILL.md');
  assert.deepEqual(get.result.skill, list.result.skills.find((s) => s.uri === get.result.skill.uri));
  assert.equal(getMissing.error.code, -32602);
  assert.equal(readMissing.error.code, -32602);
  assert.equal(badCursor.error.code, -32602);

  const listed = resList.result.resources.map((r) => r.uri).sort();
  const manifest = list.result.skills.flatMap((s) => s.resources.map((r) => r.uri)).sort();
  assert.deepEqual(listed, manifest, 'resources/list espone ogni file del manifest');
  const skillMd = resList.result.resources.find((r) => r.uri === 'skill://bw-dtp-simulation-golden/SKILL.md');
  assert.equal(skillMd.mimeType, 'text/markdown');
  assert.equal(skillMd.name, 'bw-dtp-simulation-golden');
});

test('stdio: ogni file letto corrisponde al manifest (byte, sha256) e il frontmatter all\'entry', async () => {
  const first = await probe({}, [{ method: 'skills/list', params: {} }]);
  const entries = first.results[0].result.skills;
  const uris = entries.flatMap((e) => e.resources.map((r) => r.uri));
  const { results } = await probe({}, uris.map((uri) => ({ method: 'resources/read', params: { uri } })));
  results.forEach((r, i) => {
    const uri = uris[i];
    const entry = entries.find((e) => e.resources.some((x) => x.uri === uri));
    const man = entry.resources.find((x) => x.uri === uri);
    const content = r.result.contents[0];
    assert.equal(content.uri, uri);
    const bytes = content.text !== undefined ? Buffer.from(content.text, 'utf-8') : Buffer.from(content.blob, 'base64');
    assert.equal(bytes.length, man.size, uri);
    assert.equal(sha(bytes), man.digest, uri);
    if (uri === entry.uri) assert.deepEqual(parseFrontmatter(content.text), entry.frontmatter);
  });
});

test('stdio: BW_SKILLS=off non dichiara l\'estensione e non risponde ai metodi', async () => {
  const { init, results } = await probe({ BW_SKILLS: 'off' }, [{ method: 'skills/list', params: {} }]);
  assert.equal(init.capabilities.extensions, undefined);
  assert.equal(init.capabilities.resources, undefined);
  assert.equal(results[0].error.code, -32601);
  assert.doesNotMatch(init.instructions, /skill:\/\//);
});
