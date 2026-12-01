import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (code, details = {}) => { throw Object.assign(new Error(code), {code, details}); };

function targetPath(root, relativePath) {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) fail('V2_TRANSITION_RELATIVE_PATH_REQUIRED');
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) {
    fail('V2_TRANSITION_PATH_ESCAPE');
  }
  let current = root;
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    if (fs.lstatSync(current).isSymbolicLink()) fail('V2_TRANSITION_LINK_REFUSED');
  }
  return target;
}

function atomicWrite(file, bytes) {
  const temp = file+'.v2-'+randomUUID()+'.tmp';
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (process.platform === 'win32' && fs.existsSync(file)) {
      const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      execFileSync(shell, ['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',
        '[IO.File]::Replace($env:V2_TRANSITION_TEMP_FILE,$env:V2_TRANSITION_TARGET_FILE,[NullString]::Value)'], {
        windowsHide:true,stdio:'pipe',env:{...process.env,
          V2_TRANSITION_TEMP_FILE:path.toNamespacedPath(temp),V2_TRANSITION_TARGET_FILE:path.toNamespacedPath(file)}});
    } else {
      fs.renameSync(temp, file);
    }
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temp); } catch {}
    throw Object.assign(new Error('V2_TRANSITION_WRITE_FAILED', {cause:error}), {
      code:'V2_TRANSITION_WRITE_FAILED',details:{filesystemCode:error.code??'UNKNOWN'}});
  }
}

function saveJournal(directory, journal) {
  atomicWrite(path.join(directory, 'transition.json'), Buffer.from(JSON.stringify(journal)));
}

function loadJournal(directory) {
  const real = fs.realpathSync(directory);
  const journal = JSON.parse(fs.readFileSync(path.join(real, 'transition.json'), 'utf8'));
  if (journal.version !== 1 || !Array.isArray(journal.entries) || !journal.entries.length ||
      !['prepared','applying','applied','recovering','recovered'].includes(journal.phase) ||
      path.dirname(real) !== fs.realpathSync(journal.root)) fail('V2_TRANSITION_JOURNAL_INVALID');
  return {directory:real,journal};
}

/** Explicit operator operation. Call only after the target Session writers are released. */
export function stageOneTimeFileTransition(root, changes, {writersReleased = false} = {}) {
  if (writersReleased !== true || !Array.isArray(changes) || !changes.length) fail('V2_TRANSITION_WRITERS_MUST_BE_RELEASED');
  root = fs.realpathSync(root);
  const seen = new Set();
  const checked = changes.map(change => {
    const target = targetPath(root, change.relativePath);
    const identity = process.platform === 'win32' ? target.toLowerCase() : target;
    if (seen.has(identity)) fail('V2_TRANSITION_DUPLICATE_TARGET');
    seen.add(identity);
    if (!Buffer.isBuffer(change.nextBytes) || !/^[a-f0-9]{64}$/.test(change.expectedSha256??'')) fail('V2_TRANSITION_CONTENT_REQUIRED');
    const before = fs.readFileSync(target);
    if (hash(before) !== change.expectedSha256) fail('V2_TRANSITION_TARGET_CHANGED');
    return {...change,before};
  });
  const directory = path.join(root, '.v2-transition-'+randomUUID());
  fs.mkdirSync(directory);
  const entries = checked.map((change,index) => {
    for (const [suffix,bytes] of [['before',change.before],['after',change.nextBytes]]) {
      const file=path.join(directory,index+'.'+suffix),fd=fs.openSync(file,'wx',0o600);
      try { fs.writeFileSync(fd,bytes);fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if(hash(fs.readFileSync(file))!==hash(bytes))fail('V2_TRANSITION_RECOVERY_COPY_CHANGED');
    }
    return {relativePath:change.relativePath,beforeSha256:hash(change.before),afterSha256:hash(change.nextBytes)};
  });
  saveJournal(directory, {version:1,root,phase:'prepared',replaced:0,entries});
  return directory;
}

export function applyOneTimeFileTransition(directory, {writersReleased = false, afterReplace} = {}) {
  if (writersReleased !== true) fail('V2_TRANSITION_WRITERS_MUST_BE_RELEASED');
  const loaded = loadJournal(directory),journal = loaded.journal;
  directory = loaded.directory;
  if (journal.phase !== 'prepared') fail('V2_TRANSITION_ALREADY_STARTED');
  const next = journal.entries.map((entry,index) => {
    const target = targetPath(journal.root, entry.relativePath);
    if (hash(fs.readFileSync(target)) !== entry.beforeSha256) fail('V2_TRANSITION_TARGET_CHANGED',{entry:index});
    const bytes = fs.readFileSync(path.join(directory,index+'.after'));
    if (hash(bytes) !== entry.afterSha256 || hash(fs.readFileSync(path.join(directory,index+'.before'))) !== entry.beforeSha256) {
      fail('V2_TRANSITION_RECOVERY_COPY_CHANGED',{entry:index});
    }
    return {target,bytes};
  });
  journal.phase = 'applying';
  saveJournal(directory,journal);
  for (const [index,change] of next.entries()) {
    if (hash(fs.readFileSync(change.target)) !== journal.entries[index].beforeSha256) fail('V2_TRANSITION_TARGET_CHANGED',{entry:index});
    atomicWrite(change.target,change.bytes);
    journal.replaced = index+1;
    saveJournal(directory,journal);
    afterReplace?.(index);
  }
  journal.phase = 'applied';
  saveJournal(directory,journal);
}

/** Refuses restoration if any target has advanced, including newly appended conversation. */
export function recoverOneTimeFileTransition(directory, {writersReleased = false} = {}) {
  if (writersReleased !== true) fail('V2_TRANSITION_WRITERS_MUST_BE_RELEASED');
  const loaded = loadJournal(directory),journal = loaded.journal;
  directory = loaded.directory;
  const restore = journal.entries.map((entry,index) => {
    const target = targetPath(journal.root,entry.relativePath);
    const current = hash(fs.readFileSync(target));
    if (current !== entry.beforeSha256 && current !== entry.afterSha256) fail('V2_TRANSITION_NEW_DATA_REQUIRES_MERGE',{entry:index});
    const bytes = fs.readFileSync(path.join(directory,index+'.before'));
    if (hash(bytes) !== entry.beforeSha256) fail('V2_TRANSITION_RECOVERY_COPY_CHANGED',{entry:index});
    return {target,bytes,needed:current!==entry.beforeSha256};
  });
  journal.phase = 'recovering';
  saveJournal(directory,journal);
  for (const change of restore) if (change.needed) atomicWrite(change.target,change.bytes);
  journal.phase = 'recovered';
  saveJournal(directory,journal);
}
