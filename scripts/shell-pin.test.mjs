import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const root = join(import.meta.dirname, '..');
const script = join(root, 'scripts/shell-pin.mjs');
const pinPath = join(root, 'native/shell/pin.json');
const generatedPath = join(root, 'packages/coding-agent/src/utils/bundled-shell-pin.generated.ts');
const runCheck = (dir = root) => spawnSync(process.execPath, [join(dir, 'scripts/shell-pin.mjs'), '--check'], { cwd: dir, encoding: 'utf8' });
const copyRepo = t => { const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'shell-pin-'));
	for (const path of ['scripts/shell-pin.mjs', 'native/shell/pin.json', 'native/shell/overlay', 'packages/coding-agent/src/utils/bundled-shell-pin.generated.ts', '.git']) {
		const target = join(dir, path); cpSync(join(root, path), target, { recursive: true });
	}
	if (existsSync(join(root, 'node_modules'))) symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction');
	t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
if (process.versions.bun) await import('../packages/coding-agent/src/utils/bundled-shell-pin.generated.ts');

test('pin check and build target are valid', () => { assert.doesNotThrow(() => execFileSync(process.execPath, [script, '--check'])); assert.match(execFileSync(process.execPath, [script, '--build-target'], { encoding: 'utf8' }).trim(), /^[0-9a-f]{40}$/); });
test('overlay sources contain the required programs', () => { for (const name of ['senpi-bash', 'senpi-sh', 'senpi-timeout']) assert.match(readFileSync(join(root, 'native/shell/overlay', name, 'main.rs'), 'utf8'), /fn main/); });
test('regression: shell-pin temp copies are minimal and cleaned up', t => {
	const before = new Set(readdirSync(process.env.TMPDIR ?? '/tmp'));
	const sentinelDir = join(root, 'packages/.senpi-runtime-regression');
	mkdirSync(sentinelDir, { recursive: true }); writeFileSync(join(sentinelDir, 'leak-sentinel'), 'must not be copied');
	t.after(() => rmSync(sentinelDir, { recursive: true, force: true }));
	const dir = copyRepo(t);
	assert.equal(existsSync(join(dir, 'packages/.senpi-runtime-regression')), false);
	if (existsSync(join(root, 'node_modules'))) assert.equal(lstatSync(join(dir, 'node_modules')).isSymbolicLink(), true); else assert.equal(existsSync(join(dir, 'node_modules')), false);
	t.after(() => {
		const after = new Set(readdirSync(process.env.TMPDIR ?? '/tmp'));
		assert.deepEqual([...after].filter(name => !before.has(name) && name.startsWith('shell-pin-')), []);
	});
});

test('invalid candidate commit names its field', t => { const dir = copyRepo(t); const path = join(dir, 'native/shell/pin.json'); const value = JSON.parse(readFileSync(path)); value.candidate.commit = 'v19.8.6'; writeFileSync(path, JSON.stringify(value)); const result = runCheck(dir); assert.notEqual(result.status, 0); assert.match(result.stderr, /candidate\.commit/); });
test('overlay digest mutation is rejected', t => { const dir = copyRepo(t); const path = join(dir, 'native/shell/overlay/senpi-sh/main.rs'); writeFileSync(path, `${readFileSync(path)}\n`); const result = runCheck(dir); assert.notEqual(result.status, 0); assert.match(result.stderr, /overlay\.sha256/); });
test('generated constant mismatch is rejected', t => { const dir = copyRepo(t); writeFileSync(join(dir, 'packages/coding-agent/src/utils/bundled-shell-pin.generated.ts'), 'export const BUNDLED_SHELL_PIN = {};\n'); const result = runCheck(dir); assert.notEqual(result.status, 0); assert.match(result.stderr, /generated constant/); });
test('generated constant matches the current pin', () => { const pin = JSON.parse(readFileSync(pinPath)); const expected = `export const BUNDLED_SHELL_PIN = ${JSON.stringify(pin.published ?? null)};\n`; assert.equal(readFileSync(generatedPath, 'utf8'), expected); });
test('equal candidate and published versions are rejected', t => { const dir = copyRepo(t); const path = join(dir, 'native/shell/pin.json'); const value = JSON.parse(readFileSync(path)); value.published = { commit: value.candidate.commit, tag: value.candidate.tag, version: value.candidate.version, artifacts: Object.fromEntries(['win32-x64', 'win32-arm64'].map(arch => [arch, { files: Object.fromEntries(['bash.exe', 'sh.exe', 'tools/timeout.exe'].map(file => [file, { sha256: '0'.repeat(64), size: 1 }])) }] )) }; writeFileSync(path, JSON.stringify(value)); writeFileSync(join(dir, 'packages/coding-agent/src/utils/bundled-shell-pin.generated.ts'), `export const BUNDLED_SHELL_PIN = ${JSON.stringify(value.published)};\n`); const result = runCheck(dir); assert.notEqual(result.status, 0); assert.match(result.stderr, /candidate.version/); });

test('published artifacts require both arches and all overlay files', t => { const dir = copyRepo(t); const path = join(dir, 'native/shell/pin.json'); const value = JSON.parse(readFileSync(path)); value.published = { commit: value.candidate.commit, tag: value.candidate.tag, version: '0.9.0', artifacts: { 'win32-x64': { files: { 'bash.exe': { sha256: '0'.repeat(64), size: 1 }, 'tools/timeout.exe': { sha256: '0'.repeat(64), size: 1 } } } } }; writeFileSync(path, JSON.stringify(value)); writeFileSync(join(dir, 'packages/coding-agent/src/utils/bundled-shell-pin.generated.ts'), `export const BUNDLED_SHELL_PIN = ${JSON.stringify(value.published)};\n`); const result = runCheck(dir); assert.notEqual(result.status, 0); assert.match(result.stderr, /published\.artifacts arches invalid/); });

test('assert-checkout reports both expected and actual commits', t => { const dir = copyRepo(t); const result = spawnSync(process.execPath, [script, '--assert-checkout', dir], { encoding: 'utf8' }); assert.equal(result.status, 1); assert.match(result.stderr, /checkout [0-9a-f]{40} does not match [0-9a-f]{40}/); });

test('assert-checkout rejects a different commit', () => { const result = spawnSync(process.execPath, [script, '--assert-checkout', root], { encoding: 'utf8' }); assert.equal(result.status, 1); assert.match(result.stderr, /checkout .* does not match/); });

test('pin CLI resolves the checkout path from a file URL with spaces and a native drive prefix', t => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'shell pin '));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const cli = join(dir, 'scripts/shell-pin.mjs');
	cpSync(script, cli);
	cpSync(pinPath, join(dir, 'native/shell/pin.json'));
	const pin = JSON.parse(readFileSync(pinPath));
	const actual = execFileSync(process.execPath, [cli, '--build-target'], { encoding: 'utf8' });
	assert.equal(actual.trim(), (pin.candidate ?? pin.published).commit);
});
