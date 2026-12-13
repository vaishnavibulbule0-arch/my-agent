# AI Bridge

A local API server that uses a headless Chrome browser to drive web-based AI chat platforms (ChatGPT, Gemini, DuckDuckGo AI) and exposes them as a simple REST API.

```
Your App  →  POST /api/chat  →  AI Bridge  →  Chrome (headless)  →  ChatGPT / Gemini / DuckDuckGo
                                           ←  JSON reply         ←
```

---

## Requirements

- Node.js v16+
- Google Chrome installed at `/Applications/Google Chrome.app` (macOS)

---

## Installation

```bash
cd ai-bridge
npm install
```

---

## First-Time Setup (Login)

Platforms like ChatGPT and Gemini require you to be logged in. Do this once — cookies are saved for future runs.

**Step 1 — Start the server with a visible browser window:**
```bash
HEADLESS=false node src/server.js
```

**Step 2 — Login manually** in the Chrome window that opens (ChatGPT, Gemini, etc.)

**Step 3 — Save your session cookies:**
```bash
curl -X POST http://localhost:3000/api/session/save \
  -H "Content-Type: application/json" \
  -d '{"model": "chatgpt"}'

curl -X POST http://localhost:3000/api/session/save \
  -H "Content-Type: application/json" \
  -d '{"model": "gemini"}'
```

After this, cookies are stored in the `sessions/` folder. You won't need to login again.

---

## Running (After First Setup)

```bash
node src/server.js
```

Server starts at `http://localhost:3000`

To change the port:
```bash
PORT=8080 node src/server.js
```

---

## API Reference

### POST `/api/chat`
Send a message to an AI platform and get a reply.

**Request body:**
```json
{
  "model": "duckduckgo",
  "message": "Explain quantum computing in simple terms"
}
```

**Available models:**
| Model | Needs Login | Notes |
|-------|-------------|-------|
| `duckduckgo` | No | Free, no account needed. Uses GPT-4o mini / Claude / Llama |
| `chatgpt` | Yes | Requires a ChatGPT account |
| `gemini` | Yes | Requires a Google account |

**Response:**
```json
{
  "model": "duckduckgo",
  "message": "Explain quantum computing in simple terms",
  "reply": "Quantum computing uses quantum bits (qubits)..."
}
```

**Example:**
```bash
curl -X POST http://localhost:3000/api/chat \
  -H "Content-Type: application/json" \
  -d '{"model": "duckduckgo", "message": "What is the capital of France?"}'
```

---

### GET `/api/models`
List all platforms and whether they are ready to use.

```bash
curl http://localhost:3000/api/models
```

**Response:**
```json
{
  "models": [
    { "id": "chatgpt",    "ready": true  },
    { "id": "gemini",     "ready": false },
    { "id": "duckduckgo", "ready": true  }
  ]
}
```

---

### GET `/api/session/status`
Check the login status of all adapters.

```bash
curl http://localhost:3000/api/session/status
```

**Response:**
```json
{
  "chatgpt":    { "ready": true  },
  "gemini":     { "ready": false },
  "duckduckgo": { "ready": true  }
}
```

---

### POST `/api/session/save`
Save browser cookies after a manual login. Run this once per platform after logging in with `HEADLESS=false`.

```bash
curl -X POST http://localhost:3000/api/session/save \
  -H "Content-Type: application/json" \
  -d '{"model": "chatgpt"}'
```

**Response:**
```json
{ "saved": true, "ready": true }
```

---

## Project Structure

```
ai-bridge/
├── src/
│   ├── server.js           ← Express API server
│   ├── browser.js          ← Puppeteer Chrome manager + session storage
│   └── adapters/
│       ├── base.js         ← Base class for all adapters
│       ├── chatgpt.js      ← ChatGPT adapter
│       ├── gemini.js       ← Gemini adapter
│       └── duckduckgo.js   ← DuckDuckGo AI adapter
├── sessions/               ← Saved login cookies (auto-created, gitignored)
├── .env                    ← Environment config
├── package.json
└── README.md
```

---

## Configuration

Edit `.env` to change settings:

```env
PORT=3000
HEADLESS=true
```

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Port the API server listens on |
| `HEADLESS` | `true` | Set to `false` to see the browser window |

---

## Adding a New AI Platform

1. Create `src/adapters/yourplatform.js`:

```js
const BaseAdapter = require('./base');

class YourPlatformAdapter extends BaseAdapter {
  constructor() {
    super('yourplatform');
    this.url = 'https://yourplatform.com/chat';
  }

  async init(context) {
    this.page = await context.newPage();
    if (context._savedCookies) await this.page.setCookie(...context._savedCookies);
    await this.page.goto(this.url, { waitUntil: 'domcontentloaded' });
    this.ready = await this.isLoggedIn();
  }

  async isLoggedIn() {
    try {
      await this.page.waitForSelector('#your-input-selector', { timeout: 8000 });
      return true;
    } catch { return false; }
  }

  async sendMessage(message) {
    if (!this.ready) throw new Error('Not ready');
    // type message, click send, wait for response...
    return 'response text';
  }
}

module.exports = YourPlatformAdapter;
```

2. Register it in `src/server.js`:

```js
const YourPlatformAdapter = require('./adapters/yourplatform');

const ADAPTERS = {
  // ...existing adapters...
  yourplatform: new YourPlatformAdapter(),
};
```

---

## Use in Your Code

**JavaScript / Node.js:**
```js
const res = await fetch('http://localhost:3000/api/chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'duckduckgo', message: 'Hello!' }),
});
const { reply } = await res.json();
console.log(reply);
```

**Python:**
```python
import requests

res = requests.post('http://localhost:3000/api/chat', json={
    'model': 'duckduckgo',
    'message': 'Hello!'
})
print(res.json()['reply'])
```

---

## Troubleshooting

**"Not ready — login required"**
Run with `HEADLESS=false`, login in the browser window, then call `/api/session/save`.

**Browser doesn't launch**
Make sure Chrome is installed at `/Applications/Google Chrome.app`. On other OS, update `CHROME_PATH` in `src/browser.js`.

**Response not extracted**
AI platform UIs change over time. Open the browser with `HEADLESS=false` and inspect the page to find the correct CSS selector for the response element, then update the adapter file.

---

## Disclaimer

This tool automates web browsers for personal use. Automated access may be against the Terms of Service of some platforms (ChatGPT, Gemini). Use responsibly and only for personal, non-commercial purposes.
