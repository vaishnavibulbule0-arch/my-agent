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
  const { cmd, cwd, timeout } = req.body;
  if (!cmd || typeof cmd !== 'string') return res.status(400).json({ error: 'cmd required' });
  try {
    const result = await system.runCommand(cmd, cwd, timeout);
    console.log(`[exec] ${cmd.slice(0, 80)}`);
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

// ── Smart conversational agent ────────────────────────────────────────────────
// Injects LIVE system data into every AI prompt so it can answer system
// questions accurately and execute commands on the machine.

app.post('/api/agent/chat', async (req, res) => {
  const { message, model = 'duckduckgo', history = [], cwd } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });

  const adapter = ADAPTERS[model];
  if (!adapter?.ready) return res.status(503).json({ error: `Model "${model}" not ready` });

  const os = require('os');

  // Gather live system data in parallel (don't block on failure)
  const [status, procs] = await Promise.all([
    system.getStatus().catch(() => null),
    system.listProcesses().catch(() => []),
  ]);

  // Build the system context block
  const sysBlock = status ? `
=== LIVE SYSTEM DATA (real, current) ===
Host: ${status.hostname} | macOS | ${status.arch}
CPU:  ${status.cpu.percent}% used | ${status.cpu.cores} cores | ${status.cpu.model}
RAM:  ${(status.memory.used/1e9).toFixed(1)} GB used / ${(status.memory.total/1e9).toFixed(1)} GB total (${status.memory.usedPercent}%)
Disk: ${(status.disk.used/1e9).toFixed(1)} GB used / ${(status.disk.total/1e9).toFixed(1)} GB total (${status.disk.usedPercent}%)
Uptime: ${Math.floor(status.uptime/3600)}h ${Math.floor((status.uptime%3600)/60)}m
Home: ${status.homedir}
CWD:  ${cwd || status.homedir}

TOP PROCESSES (by CPU):
${procs.slice(0, 12).map(p =>
  `  PID ${String(p.pid).padEnd(6)} CPU ${String(p.cpu+'%').padEnd(6)} MEM ${String(p.mem+'%').padEnd(6)} ${p.command.slice(0, 50)}`
).join('\n')}
=== END SYSTEM DATA ===
` : '(system data unavailable)';

  // Build conversation history block
  const histBlock = history.length
    ? '\n=== CONVERSATION SO FAR ===\n' +
      history.map(h => `${h.role === 'user' ? 'User' : 'Agent'}: ${h.content}`).join('\n') +
      '\n=== END HISTORY ===\n'
    : '';

  const prompt = `You are a smart system agent running directly on the user's macOS computer. You have real-time access to this machine's data.

${sysBlock}
${histBlock}
RULES — follow these exactly:
1. When asked about system info (storage, CPU, RAM, processes, uptime, etc.) — USE the live data above. It is real. Answer directly with the numbers.
2. When asked to DO something (create folder, install package, write file, run a script, kill a process) — reply with a brief explanation followed by the shell command inside a \`\`\`bash code block. The command will be automatically executed on the machine.
3. NEVER say "I cannot access your system" — you can. The data is right above.
4. NEVER ask "which OS are you on?" — it is macOS.
5. Keep answers short and direct.

User: ${message}`;

  try {
    console.log(`[agent-chat] model=${model} msg="${message.slice(0,60)}"`);
    const aiResponse = await adapter.sendMessage(prompt);

    // Extract and run any bash command the AI generated
    const extractedCmd = system.extractBashCommand(aiResponse);
    let execution = null;
    if (extractedCmd) {
      console.log(`[agent-chat] exec: ${extractedCmd.slice(0, 80)}`);
      execution = await system.runCommand(extractedCmd, cwd || status?.homedir);
    }

    res.json({ aiResponse, extractedCmd, execution });
  } catch (e) {
    console.error('[agent-chat] error:', e.message);
    res.status(500).json({ error: e.message });
  }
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
