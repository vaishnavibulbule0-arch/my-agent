const os   = require('os');
const fs   = require('fs');
const path = require('path');
const { exec, execFile } = require('child_process');

// ── CPU % (two-snapshot method) ───────────────────────────────────────────────

function cpuSnapshot() {
  return os.cpus().map(c => ({ ...c.times }));
}

async function sampleCpuPercent(delayMs = 500) {
  const a = cpuSnapshot();
  await new Promise(r => setTimeout(r, delayMs));
  const b = cpuSnapshot();
  let idle = 0, total = 0;
  for (let i = 0; i < a.length; i++) {
    for (const k of Object.keys(a[i])) {
      const d = b[i][k] - a[i][k];
      total += d;
      if (k === 'idle') idle += d;
    }
  }
  return total === 0 ? 0 : Math.round((1 - idle / total) * 100);
}

// ── Disk usage ────────────────────────────────────────────────────────────────

function getDiskUsage(mount = '/') {
  return new Promise((resolve) => {
    execFile('df', ['-k', mount], (err, stdout) => {
      if (err) return resolve(null);
      const parts = stdout.trim().split('\n')[1]?.trim().split(/\s+/);
      if (!parts || parts.length < 4) return resolve(null);
      const total = parseInt(parts[1]) * 1024;
      const used  = parseInt(parts[2]) * 1024;
      const free  = parseInt(parts[3]) * 1024;
      resolve({ total, used, free, usedPercent: Math.round((used / total) * 100) });
    });
  });
}

// ── Full system status ────────────────────────────────────────────────────────

async function getStatus() {
  const [cpuPercent, disk] = await Promise.all([sampleCpuPercent(400), getDiskUsage('/')]);
  const totalMem = os.totalmem();
  const freeMem  = os.freemem();
  const cpus     = os.cpus();
  return {
    hostname:   os.hostname(),
    platform:   os.platform(),
    arch:       os.arch(),
    homedir:    os.homedir(),
    uptime:     os.uptime(),
    loadavg:    os.loadavg(),
    cpu: {
      percent: cpuPercent,
      model:   cpus[0]?.model || 'unknown',
      cores:   cpus.length,
    },
    memory: {
      total:       totalMem,
      free:        freeMem,
      used:        totalMem - freeMem,
      usedPercent: Math.round(((totalMem - freeMem) / totalMem) * 100),
    },
    disk,
  };
}

// ── Process list ──────────────────────────────────────────────────────────────

function listProcesses() {
  return new Promise((resolve, reject) => {
    // -A = all processes, -o = custom format; works on macOS and Linux
    execFile('ps', ['-A', '-o', 'pid,pcpu,pmem,user,comm'], (err, stdout) => {
      if (err) return reject(err);
      const lines = stdout.trim().split('\n').slice(1);
      const procs = lines.map(l => {
        const p = l.trim().split(/\s+/);
        return {
          pid:     parseInt(p[0]),
          cpu:     parseFloat(p[1]),
          mem:     parseFloat(p[2]),
          user:    p[3] || '',
          command: p.slice(4).join(' ').slice(0, 80),
        };
      }).filter(p => !isNaN(p.pid));
      // Sort by CPU desc, return top 60
      procs.sort((a, b) => b.cpu - a.cpu);
      resolve(procs.slice(0, 60));
    });
  });
}

// ── Kill process ──────────────────────────────────────────────────────────────

function killProcess(pid) {
  pid = parseInt(pid);
  if (!pid || pid <= 1) throw new Error('Invalid PID');
  if (pid === process.pid) throw new Error('Cannot kill the server process');
  process.kill(pid, 'SIGTERM');
  return { killed: true, pid };
}

// ── Run shell command ─────────────────────────────────────────────────────────

function runCommand(cmd, cwd, timeoutMs = 15000, sudoPass) {
  let finalCmd = cmd;
  if (sudoPass && /\bsudo\b/.test(cmd)) {
    // Inject password via stdin: printf 'pass\n' | sudo -S ...
    finalCmd = `printf '%s\\n' ${JSON.stringify(sudoPass)} | ${cmd.replace(/\bsudo\b/g, 'sudo -S')}`;
  }
  return new Promise(resolve => {
    const child = exec(finalCmd, {
      cwd:       cwd || os.homedir(),
      timeout:   Math.min(timeoutMs, 60000),
      maxBuffer: 2 * 1024 * 1024,
      shell:     true,
    }, (err, stdout, stderr) => {
      resolve({
        stdout:    stdout || '',
        stderr:    stderr || '',
        code:      err?.code ?? 0,
        timedOut:  err?.killed ?? false,
        error:     err && !stderr ? err.message : null,
      });
    });
    child.on('error', err => resolve({ stdout: '', stderr: '', code: 1, timedOut: false, error: err.message }));
  });
}

// macOS GUI auth dialog — no password required, shows native prompt
function runCommandAsSudo(cmd, cwd, timeoutMs = 60000) {
  const tmpFile = `/tmp/aiagent_${Date.now()}.sh`;
  const escaped = (cwd || os.homedir()).replace(/"/g, '\\"');
  const script  = `#!/bin/bash\ncd "${escaped}"\n${cmd}\n`;
  return new Promise(async resolve => {
    try {
      await fs.promises.writeFile(tmpFile, script, { mode: 0o755 });
      const child = exec(
        `osascript -e 'do shell script "bash ${tmpFile}" with administrator privileges'`,
        { timeout: Math.min(timeoutMs, 120000), maxBuffer: 2 * 1024 * 1024 },
        async (err, stdout, stderr) => {
          await fs.promises.unlink(tmpFile).catch(() => {});
          resolve({ stdout: stdout || '', stderr: stderr || (err?.message || ''), code: err ? 1 : 0, timedOut: err?.killed ?? false });
        }
      );
      child.on('error', async err => {
        await fs.promises.unlink(tmpFile).catch(() => {});
        resolve({ stdout: '', stderr: err.message, code: 1, timedOut: false });
      });
    } catch (e) {
      resolve({ stdout: '', stderr: e.message, code: 1, timedOut: false });
    }
  });
}

// ── File system helpers ───────────────────────────────────────────────────────

async function listFiles(dirPath) {
  const resolved = path.resolve(dirPath || os.homedir());
  const entries  = await fs.promises.readdir(resolved, { withFileTypes: true });
  const items    = await Promise.all(entries.map(async e => {
    let size = 0, mtime = null;
    try {
      const st = await fs.promises.stat(path.join(resolved, e.name));
      size  = st.size;
      mtime = st.mtime.toISOString();
    } catch {}
    return { name: e.name, type: e.isDirectory() ? 'dir' : 'file', size, mtime };
  }));
  items.sort((a, b) => (a.type === 'dir' ? -1 : 1) - (b.type === 'dir' ? -1 : 1) || a.name.localeCompare(b.name));
  return { path: resolved, entries: items };
}

async function makeDir(dirPath) {
  const resolved = path.resolve(dirPath);
  await fs.promises.mkdir(resolved, { recursive: true });
  return { created: true, path: resolved };
}

// ── Extract bash command from AI response ─────────────────────────────────────

function extractBashCommand(aiText) {
  const fenced = aiText.match(/```(?:bash|sh|shell|zsh|cmd|powershell|terminal)?\s*\n?([\s\S]+?)```/);
  if (fenced) return fenced[1].trim();
  const inline = aiText.match(/`([^`\n]+)`/);
  if (inline) return inline[1].trim();
  return null;
}

function extractAllBashCommands(aiText) {
  const commands = [];
  const regex = /```(?:bash|sh|shell|zsh|cmd|powershell|terminal)?\s*\n?([\s\S]+?)```/g;
  let m;
  while ((m = regex.exec(aiText)) !== null) {
    const cmd = m[1].trim();
    if (cmd) commands.push(cmd);
  }
  return commands;
}

module.exports = { getStatus, listProcesses, killProcess, runCommand, runCommandAsSudo, listFiles, makeDir, extractBashCommand, extractAllBashCommands };
