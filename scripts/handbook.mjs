// Consumer bootstrap: copy this file unchanged to scripts/handbook.mjs.
// Derived from Uniwares-LTD/unibase scripts/handbook.mjs; see provenance.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, lstatSync, mkdirSync, writeFileSync, renameSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const handbookOrigin = 'https://github.com/Uniwares-LTD/handbook.git';
export const sharedSkills = ['capture-project-learnings', 'compile-feature-spec', 'manage-issues', 'review-change', 'sync-docs-issues', 'work-on-task'];
const normalize = value => value.replace(/^git@github.com:/, 'https://github.com/').replace(/\.git\/?$/, '').replace(/\/$/, '').toLowerCase();
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// Reads many Git objects with one process. Each name must resolve to an object of its expected type
// (blob unless given); a missing, ambiguous or wrong-type object throws. Kept identical in
// refresh-handbook.mjs and handbook.mjs, which both must run without other repository files.
function readObjects(cwd, names, types = {}) {
  if (!names.length) return new Map();
  if (names.some(name => /[\r\n\0]/.test(name))) throw new Error('Unsafe Git object name.');
  const output = execFileSync('git', ['cat-file', '--batch'], { cwd, input: names.join('\n') + '\n', windowsHide: true, timeout: 60000, maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  const objects = new Map();
  let at = 0;
  for (const name of names) {
    const end = output.indexOf(10, at);
    const header = end < 0 ? null : output.toString('utf8', at, end).match(/^[a-f0-9]{40,64} ([a-z]+) (\d+)$/);
    if (!header) throw new Error(`Missing Git object: ${name}`);
    if (header[1] !== (types[name] ?? 'blob')) throw new Error(`Unexpected Git object type ${header[1]}: ${name}`);
    const start = end + 1, stop = start + Number(header[2]);
    if (output[stop] !== 10) throw new Error(`Truncated Git object: ${name}`);
    objects.set(name, output.subarray(start, stop));
    at = stop + 1;
  }
  return objects;
}
function ordinary(directory) {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Handbook path must be an ordinary checkout directory.');
}
export function resolveHandbook(root, explicit, environment = process.env) {
  const chosen = explicit || environment.UNIWARES_HANDBOOK_PATH, target = path.resolve(root, chosen || '../handbook');
  if (chosen || existsSync(target)) return target;
  // A linked worktree can sit anywhere; the Handbook is beside its main checkout.
  try {
    const beside = path.resolve(root, git(root, 'rev-parse', '--git-common-dir'), '../../handbook');
    if (existsSync(beside)) return beside;
  } catch { /* not a Git checkout */ }
  return target;
}
function inspect(directory, origin) {
  ordinary(directory);
  if (normalize(git(directory, 'remote', 'get-url', 'origin')) !== normalize(origin)) throw new Error('Unexpected handbook origin; directory left untouched.');
  const metadata = git(directory, 'rev-parse', '--absolute-git-dir');
  const file = path.join(metadata, 'uniwares-handbook-baseline.json');
  const baseline = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  if (baseline && (normalize(baseline.origin) !== normalize(origin) || !/^[a-f0-9]{40,64}$/.test(baseline.revision))) throw new Error('Invalid handbook baseline.');
  return { metadata, baseline };
}
function validateBootstrap(directory, revision, baseline) {
  if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error('Expected full revision.');
  const commit = `${revision}^{commit}`, contract = `${revision}:handbook-contract.json`, helper = `${revision}:scripts/refresh-handbook.mjs`;
  const guidance = ['docs/work-policy.md', 'docs/project.md', 'docs/onboarding.md'].map(file => `${revision}:${file}`);
  const hasContract = git(directory, 'ls-tree', '--name-only', revision).split('\n').includes('handbook-contract.json');
  // The recorded baseline must still name a commit, whatever revision was asked for.
  const recorded = `${baseline?.revision ?? revision}^{commit}`;
  const objects = readObjects(directory, [...new Set([commit, recorded, ...guidance, helper, ...(hasContract ? [contract] : [])])], { [commit]: 'commit', [recorded]: 'commit' });
  for (const file of guidance) if (!objects.get(file).toString('utf8').trim()) throw new Error(`Missing guidance: ${file}`);
  if (hasContract && JSON.parse(objects.get(contract).toString('utf8')).protocolVersion !== 1) throw new Error('Unsupported Handbook protocol; update launcher explicitly.');
  return objects.get(helper).toString('utf8');
}

// Full committed snapshot preserves relative dependencies. Never executes its contents.
// Revalidate every cached file before reuse; do not silently repair modified snapshots.
export function materialize(directory, revision, { origin = handbookOrigin } = {}) {
  const { metadata, baseline } = inspect(directory, origin);
  validateBootstrap(directory, revision, baseline);
  const base = path.join(metadata, 'uniwares-handbook-resources');
  mkdirSync(base, { recursive: true });
  ordinary(base);
  const destination = path.join(base, revision);
  const entries = git(directory, 'ls-tree', '-rz', '--full-tree', revision).split('\0').filter(Boolean).map(line => {
    const match = line.match(/^(100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/);
    if (!match) throw new Error('Snapshot contains a symlink or unsupported Git entry.');
    const name = match[3];
    if (name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..' || part.includes(':') || part.toLowerCase() === '.git')) throw new Error('Unsafe snapshot path.');
    return { name, mode: match[1], object: match[2] };
  });
  const objects = readObjects(directory, [...new Set(entries.map(entry => entry.object))]);
  const contents = new Map(entries.map(entry => [entry.name, objects.get(entry.object)]));
  const verify = target => {
    ordinary(target);
    const expected = new Set(entries.map(e => e.name));
    const walk = (dir, prefix = '') => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const name = prefix + item.name;
        if (item.isSymbolicLink()) throw new Error('Modified resource snapshot: symlink.');
        if (item.isDirectory()) walk(path.join(dir, item.name), name + '/');
        else if (!expected.delete(name) || !readFileSync(path.join(dir, item.name)).equals(contents.get(name))) throw new Error(`Modified resource snapshot: ${name}`);
      }
    };
    walk(target);
    if (expected.size) throw new Error('Incomplete resource snapshot.');
  };
  if (existsSync(destination)) verify(destination);
  else {
    const temporary = path.join(base, `${revision}.${process.pid}.${Date.now()}.tmp`);
    mkdirSync(temporary);
    for (const entry of entries) {
      const target = path.join(temporary, entry.name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, contents.get(entry.name), { mode: entry.mode === '100755' ? 0o755 : 0o644 });
    }
    try { renameSync(temporary, destination); }
    catch (error) { if (!existsSync(destination)) throw error; verify(destination); }
  }
  return { path: directory, revision, resourcePath: destination };
}

const sharedStartReads = ['docs/bootstrap.md', 'docs/guidance/communication.md'];
// The check is often the only start step a session runs, so its output names every start
// read: shared files at the retained revision, then this repository's own guidance files.
// Older committed helpers lack mustRead, so the launcher supplies it too.
function withStartReads(root, result) {
  if (!result?.revision || !result.path) return result;
  const local = [];
  try {
    const config = JSON.parse(readFileSync(path.join(root, 'handbook.json'), 'utf8'));
    for (const key of ['guidance', 'sourceMap', 'preferences']) if (typeof config?.[key] === 'string') local.push(config[key]);
  } catch { /* Readiness reports invalid metadata; the shared reads still apply. */ }
  const shared = result.mustRead ?? sharedStartReads.map(file => ['git', '-C', result.path, 'show', `${result.revision}:${file}`]);
  return { ...result, mustRead: [...shared, ...local],
    next: 'Before the first action: read every mustRead entry (shared commands, then repository files), load the skill for the request in this session, and reply with the communication guide headings.' };
}

// The Session contract at the last synchronized revision, for the startup hook. It only reads local
// Git objects: no network, refresh or write. It never throws, so a session always starts.
export function sessionContract({ root, directory, origin = handbookOrigin } = {}) {
  try {
    root = path.resolve(root || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
    directory = resolveHandbook(root, directory);
    const revision = inspect(directory, origin).baseline?.revision ?? git(directory, 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}');
    const guide = git(directory, 'show', `${revision}:docs/guidance/communication.md`).replace(/\r\n/g, '\n');
    const section = guide.split(/^(?=## )/m).find(part => part.startsWith('## Session contract\n'));
    if (!section) throw new Error('that revision has no Session contract');
    return `Shared Handbook rules at ${revision}:\n\n${section.trim()}`;
  } catch (error) {
    return `The Handbook's Session contract could not be loaded (${String(error.message).split('\n')[0]}). Read "Session contract" in the Handbook's docs/guidance/communication.md before the first action.`;
  }
}

export async function runHandbook(command, { root, directory, force = false, revision, origin = handbookOrigin } = {}) {
  root = path.resolve(root || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  directory = resolveHandbook(root, directory);
  if (!['setup', 'check', 'doctor', 'resources'].includes(command)) throw new Error('Use setup, check, doctor or resources.');
  if (!existsSync(directory)) {
    if (command !== 'setup') {
      const error = new Error(`HANDBOOK_SETUP_REQUIRED: Handbook unavailable.\nOrigin: ${origin}\nDestination: ${directory}\nAfter approval, run npm run handbook:setup with -- --path set to this destination (quote it for your shell).\nPause only Handbook-dependent decisions.`);
      error.code = 'HANDBOOK_SETUP_REQUIRED';
      error.path = directory;
      error.origin = origin;
      throw error;
    }
    mkdirSync(path.dirname(directory), { recursive: true });
    git(path.dirname(directory), 'clone', '--branch', 'main', '--single-branch', origin, directory);
  }
  const { baseline } = inspect(directory, origin);
  if (command === 'resources') return materialize(directory, revision, { origin });
  const state = git(directory, 'status', '--porcelain=v2', '--branch', '--untracked-files=all').split('\n');
  const dirty = state.some(line => line && !line.startsWith('# '));
  const branch = state.find(line => line.startsWith('# branch.head '))?.slice('# branch.head '.length).replace(/^\(detached\)$/, '') ?? '';
  if (!baseline && (dirty || branch !== 'main')) {
    if (command === 'doctor') return { path: directory, branch, dirty, revision: null, usable: false, warnings: ['No usable baseline; preserve local work.'] };
    throw new Error('No synchronized baseline and checkout is dirty or not on main. Preserve local work.');
  }
  if (!baseline) {
    try { git(directory, 'merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main'); }
    catch { throw new Error('No baseline and main is ahead, diverged or lacks origin/main. Preserve checkout; reconcile setup before executing shared code.'); }
  }
  // Bootstrap from committed clean main; later runs execute the last accepted helper.
  const selected = baseline?.revision || git(directory, 'rev-parse', 'HEAD');
  const source = validateBootstrap(directory, selected);
  const helper = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  if (typeof helper.refresh !== 'function' || typeof helper.diagnose !== 'function') throw new Error('Incompatible committed helper.');
  helper.validateRevision?.(directory, selected);
  if (command !== 'doctor') return withStartReads(root, helper.refresh(directory, { origin, force }));
  const details = helper.diagnose(directory, { origin }), warnings = [];
  let names = sharedSkills;
  const integration = path.join(root, 'handbook.json');
  if (existsSync(integration)) {
    try {
      const config = JSON.parse(readFileSync(integration, 'utf8'));
      if (!config || config.version !== 1 || !['source', 'consumer'].includes(config.kind) ||
          !Array.isArray(config.technologySkills) || config.technologySkills.some(name => typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name))) {
        throw new Error('Expected version 1, kind source|consumer and a technologySkills array of skill names.');
      }
      names = [...sharedSkills, 'maintain-project', 'maintain-docs', ...config.technologySkills];
    } catch (error) { warnings.push(`Invalid handbook.json: ${error.message} Run handbook:ready and repair local metadata.`); }
  }
  const committed = details.revision && new Set(git(directory, 'ls-tree', '-rz', '--name-only', details.revision, '--', '.agents/skills/').split('\0'));
  for (const name of new Set(names)) {
    if (typeof name !== 'string' || !/^[a-z0-9-]+$/.test(name)) { warnings.push('Invalid selected skill name; run handbook:ready.'); continue; }
    const local = path.join(root, '.agents/skills', name, 'SKILL.md');
    if (!existsSync(local)) { warnings.push(`Missing local entrypoint: ${name}`); continue; }
    const content = readFileSync(local, 'utf8');
    const identity = content.match(/^name: ["']?([^\r\n"']+)/m)?.[1];
    if (identity !== name) warnings.push(`Incompatible local entrypoint: ${name}`);
    if (committed && !committed.has(`.agents/skills/${name}/SKILL.md`)) warnings.push(`Shared skill unavailable at cached revision: ${name}`);
  }
  return { ...details, warnings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    // pnpm passes a literal `--` separator on; npm removes it.
    const [command, ...args] = process.argv.slice(2).filter(arg => arg !== '--');
    const options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--path' && args[i + 1]) options.directory = args[++i];
      else if (args[i] === '--revision' && args[i + 1] && command === 'resources') options.revision = args[++i];
      else if (args[i] === '--force' && command === 'check') options.force = true;
      else throw new Error('Usage: handbook.mjs setup|check|doctor|contract [--path PATH] [--force (check only)]; resources --revision SHA [--path PATH]');
    }
    if (command === 'contract') console.log(sessionContract(options));
    else console.log(JSON.stringify(await runHandbook(command, options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
