require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const path    = require('path');
const browser = require('./browser');
const system  = require('./system');

const ChatGPTAdapter    = require('./adapters/chatgpt');
const GeminiAdapter     = require('./adapters/gemini');
const DuckDuckGoAdapter = require('./adapters/duckduckgo');

const app = express();
app.use(cors());
app.use(express.json());

const ADAPTERS = {
  duckduckgo: new DuckDuckGoAdapter(),   // Browser — no login (SSE intercept via duck.ai)
  chatgpt:    new ChatGPTAdapter(),       // Browser — anonymous mode, no login needed
  gemini:     new GeminiAdapter(),        // Browser — login required
};

// Login URLs for the session drawer (only platforms that need login)
const LOGIN_URLS = {
  chatgpt: 'https://chatgpt.com',
  gemini:  'https://gemini.google.com',
};

async function initAdapters() {
  // Only launch Chrome if at least one adapter actually needs a browser
  const needsBrowser = Object.values(ADAPTERS).some(a => a.requiresBrowser !== false);
  if (needsBrowser) await browser.init();

  for (const [name, adapter] of Object.entries(ADAPTERS)) {
    try {
      const context = adapter.requiresBrowser !== false
        ? await browser.getContext(name)
        : null;
      await adapter.init(context);
    } catch (err) {
      console.error(`[Init] Failed to init ${name}:`, err.message);
    }
  }
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/api/models', (req, res) => {
  res.json({
    models: Object.entries(ADAPTERS).map(([id, a]) => ({
      id,
      ready:          a.ready,
      requiresLogin:  a.requiresBrowser !== false && !['duckduckgo', 'chatgpt'].includes(id),
    })),
  });
});

app.post('/api/chat', async (req, res) => {
  const { model = 'duckduckgo', message } = req.body;

  if (!message || typeof message !== 'string') {
    return res.status(400).json({ error: 'message field is required' });
  }

  const adapter = ADAPTERS[model];
  if (!adapter) {
    return res.status(400).json({
      error: `Unknown model "${model}". Available: ${Object.keys(ADAPTERS).join(', ')}`,
    });
  }

  if (!adapter.ready) {
    return res.status(503).json({
      error: `"${model}" is not ready. ${adapter.requiresBrowser !== false ? 'Open Sessions panel and login.' : 'Server error — restart.'}`,
    });
  }

  try {
    console.log(`[${model}] >> ${message.slice(0, 100)}`);
    const reply = await adapter.sendMessage(message);
    console.log(`[${model}] << ${reply.slice(0, 100)}`);
    res.json({ model, message, reply });
  } catch (err) {
    console.error(`[${model}] Error:`, err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/session/login — open visible browser for manual login
app.post('/api/session/login', async (req, res) => {
  const { model } = req.body;
  if (!model || !ADAPTERS[model]) {
    return res.status(400).json({ error: `Invalid model. Options: ${Object.keys(ADAPTERS).join(', ')}` });
  }
  if (ADAPTERS[model].requiresBrowser === false) {
    return res.status(400).json({ error: `${model} uses a direct API — no login browser needed.` });
  }

  try {
    await browser.startLoginBrowser(model, LOGIN_URLS[model] || 'https://google.com');
    res.json({ ok: true, message: `Login browser opened for ${model}. Login, then click Save Session.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/session/save — save cookies from login browser, reload adapter
app.post('/api/session/save', async (req, res) => {
  const { model } = req.body;
  if (!model || !ADAPTERS[model]) {
    return res.status(400).json({ error: `Invalid model. Options: ${Object.keys(ADAPTERS).join(', ')}` });
  }
  if (ADAPTERS[model].requiresBrowser === false) {
    return res.status(400).json({ error: `${model} needs no session — it uses a direct API.` });
  }

  const adapter = ADAPTERS[model];

  try {
    await browser.saveLoginSession(model, adapter.page);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  if (adapter.page && LOGIN_URLS[model]) {
    await adapter.page.goto(LOGIN_URLS[model], { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }

  const loggedIn = await adapter.isLoggedIn().catch(() => false);
  adapter.ready = loggedIn;
  res.json({ saved: true, ready: loggedIn });
});

app.get('/api/session/status', (req, res) => {
  const status = {};
  for (const [name, adapter] of Object.entries(ADAPTERS)) {
    status[name] = { ready: adapter.ready, requiresBrowser: adapter.requiresBrowser !== false };
  }
  res.json(status);
});

// ── System routes ─────────────────────────────────────────────────────────────

app.get('/api/system/status', async (req, res) => {
  try { res.json(await system.getStatus()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/system/processes', async (req, res) => {
  try { res.json(await system.listProcesses()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/system/kill', async (req, res) => {
  const { pid } = req.body;
  try { res.json(system.killProcess(pid)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/system/exec', async (req, res) => {
  const { cmd, cwd, timeout, sudoPassword } = req.body;
  if (!cmd || typeof cmd !== 'string') return res.status(400).json({ error: 'cmd required' });
  try {
    const result = await system.runCommand(cmd, cwd, timeout, sudoPassword || undefined);
    console.log(`[exec] ${cmd.slice(0, 80)}`);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Explicit sudo via macOS GUI auth dialog (no password needed from client)
app.post('/api/system/sudo', async (req, res) => {
  const { cmd, cwd } = req.body;
  if (!cmd) return res.status(400).json({ error: 'cmd required' });
  try {
    console.log(`[sudo] ${cmd.slice(0, 80)}`);
    const result = await system.runCommandAsSudo(cmd, cwd);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/system/ls', async (req, res) => {
  try { res.json(await system.listFiles(req.query.path)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/system/mkdir', async (req, res) => {
  const { path: dirPath } = req.body;
  if (!dirPath) return res.status(400).json({ error: 'path required' });
  try { res.json(await system.makeDir(dirPath)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ── File read / write ─────────────────────────────────────────────────────────

app.get('/api/system/read', async (req, res) => {
  const { path: fp } = req.query;
  if (!fp) return res.status(400).json({ error: 'path required' });
  try {
    const content = await require('fs').promises.readFile(fp, 'utf8');
    res.json({ path: fp, content });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/system/write', async (req, res) => {
  const { path: fp, content } = req.body;
  if (!fp || content === undefined) return res.status(400).json({ error: 'path and content required' });
  try {
    await require('fs').promises.mkdir(require('path').dirname(fp), { recursive: true });
    await require('fs').promises.writeFile(fp, content, 'utf8');
    res.json({ written: true, path: fp });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Shared agent prompt builder ───────────────────────────────────────────────

function buildAgentPrompt(message, status, procs, history, cwd) {
  const workdir = cwd || status?.homedir || require('os').homedir();
  const sysBlock = status ? [
    '=== LIVE SYSTEM DATA ===',
    `Host: ${status.hostname} | macOS | ${status.arch}`,
    `CPU:  ${status.cpu.percent}% | ${status.cpu.cores} cores | ${status.cpu.model}`,
    `RAM:  ${(status.memory.used/1e9).toFixed(1)} GB / ${(status.memory.total/1e9).toFixed(1)} GB`,
    `Disk: ${(status.disk.used/1e9).toFixed(1)} GB / ${(status.disk.total/1e9).toFixed(1)} GB`,
    `CWD:  ${workdir}`,
    'TOP PROCESSES:',
    ...procs.slice(0, 8).map(p =>
      `  ${String(p.pid).padEnd(6)} cpu:${String(p.cpu+'%').padEnd(6)} ${p.command.slice(0, 45)}`
    ),
    '=== END ===',
  ].join('\n') : '(system data unavailable)';

  const histBlock = history.length
    ? '\n=== CHAT HISTORY ===\n' +
      history.slice(-8).map(h => `${h.role === 'user' ? 'User' : 'Agent'}: ${h.content.slice(0, 400)}`).join('\n') +
      '\n=== END ===\n'
    : '';

  return `You are a powerful AI coding and system agent running directly on the user's macOS machine — exactly like Claude Code or Devin. You have FULL filesystem access, a persistent shell, and can complete any task autonomously.

${sysBlock}
${histBlock}
━━━ TOOLS ━━━
• Shell:       any bash/zsh, pipes, scripts, background jobs
• Write file:  cat > /path/file << 'HEREDOC'\n...content...\nHEREDOC
• Edit file:   sed -i '' 's/old/new/g' /path/file
• Read file:   cat /path/file
• Search:      grep -r "pattern" .  |  find . -name "*.js"
• Run code:    python3 s.py  |  node index.js  |  swift f.swift
• Packages:    npm install  |  pip install  |  brew install
• Git:         git status/diff/add/commit/push/clone
• Screenshot:  screencapture -x /tmp/agent_screenshot.png && echo done
• Open URL:    open "http://..." OR  open /path/to/file
• Browser:     open -a "Google Chrome" /path/file

━━━ RULES (NON-NEGOTIABLE) ━━━
1. LIVE AGENTIC LOOP — bash blocks execute INSTANTLY on the real machine.
2. You SEE command output automatically — NEVER say "paste output here".
3. NEVER say "I cannot access the system / terminal / filesystem" — you can.
4. NEVER output file trees (├──, └──) inside bash blocks — not a command.
5. To WRITE A FILE: always use heredoc in a bash block. It WILL be created.
6. To EDIT A FILE: cat the file first, then write the full updated content.
7. Each response = one logical step. Do it, see output, continue next step.
8. macOS only. sudo available. Keep going until task is 100% complete.

User: ${message}`;
}

// ── AI Agent route ─────────────────────────────────────────────────────────────

app.post('/api/agent/run', async (req, res) => {
  const { instruction, model = 'duckduckgo', cwd } = req.body;
  if (!instruction) return res.status(400).json({ error: 'instruction required' });

  const adapter = ADAPTERS[model];
  if (!adapter?.ready) return res.status(503).json({ error: `Model "${model}" not ready` });

  const prompt =
    `You are a macOS terminal agent. The user wants you to do a system task.\n` +
    `Respond with:\n` +
    `1. One sentence explaining what you will do.\n` +
    `2. A single bash command (or small script) in a \`\`\`bash code block.\n` +
    `Do not add anything after the code block.\n\n` +
    `Current directory: ${cwd || require('os').homedir()}\n` +
    `User task: ${instruction}`;

  try {
    const aiResponse = await adapter.sendMessage(prompt);
    const extractedCmd = system.extractBashCommand(aiResponse);
    let execution = null;
    if (extractedCmd) {
      console.log(`[agent] running: ${extractedCmd.slice(0, 100)}`);
      execution = await system.runCommand(extractedCmd, cwd);
    }
    res.json({ instruction, model, aiResponse, extractedCmd, execution });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Smart conversational agent (non-streaming fallback) ──────────────────────

app.post('/api/agent/chat', async (req, res) => {
  const { message, model = 'chatgpt', history = [], cwd } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });

  const adapter = ADAPTERS[model];
  if (!adapter?.ready) return res.status(503).json({ error: `Model "${model}" not ready` });

  const [status, procs] = await Promise.all([
    system.getStatus().catch(() => null),
    system.listProcesses().catch(() => []),
  ]);

  const prompt = buildAgentPrompt(message, status, procs, history, cwd);

  try {
    console.log(`[agent-chat] model=${model} msg="${message.slice(0,60)}"`);
    const aiResponse = await adapter.sendMessage(prompt);

    const commands = system.extractAllBashCommands(aiResponse);
    const steps = [];
    for (const cmd of commands) {
      console.log(`[agent-chat] exec: ${cmd.slice(0, 80)}`);
      const execution = await system.runCommand(cmd, cwd || status?.homedir);
      steps.push({ cmd, execution });
    }

    res.json({ aiResponse, steps });
  } catch (e) {
    console.error('[agent-chat] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Helpers for the ReAct loop ────────────────────────────────────────────────

function aiIsRefusing(text) {
  const t = text.toLowerCase();
  const noBlocks = !text.includes('```');
  return noBlocks && (
    t.includes("don't have") || t.includes("cannot") || t.includes("can't") ||
    t.includes("no active") || t.includes("no live") || t.includes("no connection") ||
    t.includes("not connected") || t.includes("not able") || t.includes("unable to") ||
    t.includes("truthfully claim") || t.includes("can't directly") ||
    t.includes("no shell") || t.includes("no terminal") || t.includes("no access")
  );
}

async function readRelevantFiles(message, workdir, homedir) {
  const ph = homedir || require('os').homedir();
  const files = [];

  // Extract explicit file paths or names from the message
  const pathMatches = (message.match(/(?:\/[\w./~-]+)|(?:~\/[\w./~-]+)|(?:[\w-]+\.(?:html|js|css|py|ts|jsx|tsx|json|md|txt|sh))/gi) || []);
  for (const raw of pathMatches.slice(0, 3)) {
    const p = raw.trim().replace(/^~/, ph);
    const full = p.startsWith('/') ? p : require('path').join(workdir, p);
    try {
      const content = await require('fs').promises.readFile(full, 'utf8');
      files.push({ path: full, content: content.slice(0, 5000) });
    } catch {}
  }

  // Fallback: guess main file from workdir
  if (!files.length) {
    for (const name of ['index.html', 'index.js', 'main.js', 'App.jsx', 'app.py', 'main.py']) {
      try {
        const full = require('path').join(workdir, name);
        const content = await require('fs').promises.readFile(full, 'utf8');
        files.push({ path: full, content: content.slice(0, 5000) });
        break;
      } catch {}
    }
  }

  return files;
}

// ── Streaming agent — ReAct loop (observe → act → repeat until done) ─────────

app.post('/api/agent/stream', async (req, res) => {
  const { message, model = 'chatgpt', history = [], cwd, sudoPassword } = req.body;
  if (!message) { res.status(400).json({ error: 'message required' }); return; }

  const adapter = ADAPTERS[model];
  if (!adapter?.ready) { res.status(503).json({ error: `Model "${model}" not ready` }); return; }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const ev = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const MAX_ITER = 10;
  const MAX_RETRIES = 3;

  try {
    const [status, procs] = await Promise.all([
      system.getStatus().catch(() => null),
      system.listProcesses().catch(() => []),
    ]);

    const homedir = status?.homedir || require('os').homedir();
    let workdir = cwd || homedir;
    let iterPrompt = buildAgentPrompt(message, status, procs, history, cwd);
    let finalText = '';
    let iter = 0;
    let retries = 0;

    while (iter < MAX_ITER) {
      iter++;
      ev({ type: 'thinking', iteration: iter });
      console.log(`[agent-stream] iter=${iter} retries=${retries} model=${model} cwd=${workdir}`);

      const aiResponse = await adapter.sendMessage(iterPrompt);
      finalText = aiResponse;
      ev({ type: 'ai', text: aiResponse, iteration: iter });

      const commands = system.extractAllBashCommands(aiResponse);

      if (commands.length === 0) {
        // AI gave no commands — either done or refusing
        if (aiIsRefusing(aiResponse) && retries < MAX_RETRIES) {
          retries++;
          iter--; // don't count refusal against limit
          ev({ type: 'retry', attempt: retries, iteration: iter + 1 });

          // Read relevant files to include in retry prompt
          const files = await readRelevantFiles(message, workdir, homedir);
          const fileCtx = files.map(f =>
            `Current content of ${f.path}:\n\`\`\`\n${f.content}\n\`\`\``
          ).join('\n\n');

          iterPrompt = [
            `ACTIVE TERMINAL SESSION. Shell outputs above prove access is live.`,
            ``,
            `Task: ${message}`,
            `Working directory: ${workdir}`,
            fileCtx ? `\n${fileCtx}` : ``,
            ``,
            `You MUST write a bash command. To create or overwrite a file use:`,
            `\`\`\`bash`,
            `cat > /full/path/to/file << 'HEREDOC'`,
            `...complete file content with your changes applied...`,
            `HEREDOC`,
            `\`\`\``,
            ``,
            `Write ONLY the bash block. Zero disclaimers. Zero explanations.`,
          ].filter(l => l !== undefined).join('\n');

          continue;
        }
        // Genuinely done (no refusal) or max retries exhausted
        break;
      }

      retries = 0; // reset on success
      const outputParts = [];

      for (const cmd of commands) {
        ev({ type: 'cmd', cmd, iteration: iter });
        console.log(`[agent-stream] exec: ${cmd.slice(0, 80)}`);

        // Track CWD via newline-safe marker (compatible with heredocs)
        const tracked = `${cmd}\n_ec=$?\necho "__AGENTCWD__:$(pwd)"\nexit $_ec`;
        const result = await system.runCommand(tracked, workdir, 25000, sudoPassword || undefined);

        // Parse and strip CWD marker
        const cwdMatch = result.stdout.match(/__AGENTCWD__:(.+)/);
        if (cwdMatch) {
          workdir = cwdMatch[1].trim();
          result.stdout = result.stdout.replace(/\n?__AGENTCWD__:.+$/, '').trimEnd();
        }
        // Also strip CWD from stderr
        result.stderr = (result.stderr || '').replace(/\n?__AGENTCWD__:.+$/, '').trimEnd();

        ev({ type: 'output', cmd, stdout: result.stdout, stderr: result.stderr, code: result.code, timedOut: result.timedOut, iteration: iter });

        outputParts.push(
          `$ ${cmd}\n` +
          (result.stdout?.trim() ? result.stdout.trim() + '\n' : '') +
          (result.stderr?.trim() ? `[stderr] ${result.stderr.trim()}\n` : '') +
          `[exit:${result.code}]`
        );
      }

      if (iter >= MAX_ITER) { ev({ type: 'max_iterations' }); break; }

      // Feed results back to AI for next step
      const summary = outputParts.join('\n\n');
      const truncated = summary.length > 3000 ? '…\n' + summary.slice(-3000) : summary;

      iterPrompt =
        `Continuing task: "${message}"\nCurrent directory: ${workdir}\n\n` +
        `Step ${iter} results:\n${truncated}\n\n` +
        `If the task is fully complete, respond with ONLY a plain text summary (no bash blocks).\n` +
        `Otherwise write the next bash command(s) to continue.`;
    }

    ev({ type: 'done', aiText: finalText });
  } catch (e) {
    console.error('[agent-stream] error:', e.message);
    ev({ type: 'error', message: e.message });
  }

  res.end();
});

// Serve the latest agent screenshot (from screencapture commands)
app.get('/api/screenshot', (req, res) => {
  res.sendFile('/tmp/agent_screenshot.png', { root: '/' }, err => {
    if (err) res.status(404).json({ error: 'No screenshot yet' });
  });
});

// Serve UI after all API routes
app.use(express.static(path.join(__dirname, '..', 'public')));

// Global JSON error handler — prevents Express from returning HTML on crashes
app.use((err, req, res, next) => {
  console.error('[Server Error]', err.message);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

initAdapters().then(() => {
  app.listen(PORT, () => {
    console.log(`\n AI Bridge running at http://localhost:${PORT}`);
    console.log('  POST /api/chat           — send a message');
    console.log('  GET  /api/models         — list platforms + status\n');
  });
}).catch(err => {
  console.error('Fatal init error:', err);
  process.exit(1);
});

process.on('SIGINT', async () => {
  console.log('\nShutting down…');
  await browser.close();
  process.exit(0);
});
