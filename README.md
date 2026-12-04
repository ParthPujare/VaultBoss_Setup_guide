# Serverless Telegram-to-Google-Drive Vault (Cloudflare Worker)

A lightweight, single-user serverless document vault and voice assistant running entirely on **Cloudflare Workers** (free tier). Send PDFs, Markdown files, notes, photos, or voice messages to your private Telegram bot—the Worker transcribes audio, extracts document text, classifies files against your own Markdown ruleset, files them into structured Google Drive folders, updates Markdown database tables, and maintains rolling multi-turn memory for follow-up commands.

No VPS, local server, or Docker container required.

---

## Architecture Overview

```text
Private Telegram Chat (Text / Voice / PDF / Photo)
   │  POST webhook (verified via X-Telegram-Bot-Api-Secret-Token + private chat ALLOWED_USER_ID)
   ▼
Cloudflare Worker (`src/index.js`)
   ├─ Instant Commands (`/init`, `/seedrules`, `/setrules`, `/rules`, `/index`, `/status`, `/clear`)
   ├─ Single-Owner Edge Cache (`CHAT_KV`) ──► Caches OAuth token, root & folder IDs, tree & 8-turn memory
   ├─ Voice Notes (`msg.voice`) ──► Groq Whisper (`whisper-large-v3-turbo`)
   │                                  └─ Fallback: Cloudflare Workers AI Whisper (`env.AI`)
   ├─ Text Extraction ──► Cloudflare Workers AI (`env.AI.toMarkdown`) for PDFs/Docs
   └─ Classification & Tool-Calling Agent ──► Multi-Provider Free-Tier Relay:
        1. Groq (`openai/gpt-oss-120b` + auto model discovery)
        2. Google Gemini (`gemini-flash-latest` + auto Flash failover)
        3. OpenRouter (`openrouter/free` with reasoning token cap)
        4. Cloudflare Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)
   │
   ▼
Google Drive (`Personal_Vault/` via `drive.file` OAuth scope)
   ├── 00_Core/
   │    └── _System_Instructions.md   (Your custom filing & behavior rules)
   ├── 00_Databases/
   │    ├── Certificates_DB.md        (Auto-appended certificate records)
   │    ├── Projects_DB.md            (Auto-appended project artifacts)
   │    └── Notes_Tracker.md          (Auto-appended reference notes)
   ├── 01_Projects/
   ├── 02_Reference/
   ├── 03_Inbox/
   └── _Vault_Index.md                (Master log of every filed artifact with Drive links)
```

---

## Repository Structure

```text
.
├── README.md          # Setup instructions and operational reference
├── .gitignore         # Ignores local environment files
└── src/
    └── index.js       # Complete single-file Cloudflare Worker implementation
```

---

## Step-by-Step Setup Guide

### Prerequisites
- A **Telegram** account
- A **Google** account (for Google Cloud OAuth + Google Drive)
- A **Cloudflare** account (free tier)
- At least one free LLM API key (**Groq**, **Google AI Studio**, or **OpenRouter**)

---

### Step 1: Create the Telegram Bot & Lock Down Single-User Access

1. Open Telegram and message **[@BotFather](https://t.me/BotFather)**:
   - Send `/newbot`, choose a display name and username, and copy the **`BOT_TOKEN`**.
   - *(Optional)* Send `/setjoingroups` to `@BotFather` and select **Disable** so the bot cannot be added to group chats.
2. Get your numeric Telegram User ID (so the Worker ignores messages from anyone else):
   - Message **[@userinfobot](https://t.me/userinfobot)** (or **[@RawDataBot](https://t.me/RawDataBot)**) and copy your numeric `Id` (`ALLOWED_USER_ID`).
3. Generate a random webhook secret (`TG_WEBHOOK_SECRET`) to verify incoming requests from Telegram:
   ```bash
   openssl rand -hex 24
   ```

---

### Step 2: Configure Google Drive OAuth (`drive.file` Scope)

Using the restricted `drive.file` scope ensures the Worker can only access folders and files it creates (`Personal_Vault`), keeping the rest of your Google Drive private.

1. Go to **[Google Cloud Console](https://console.cloud.google.com/)** and create a new project.
2. Navigate to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External** (or Internal if using Google Workspace).
   - Fill in the required app name and email fields.
   - Under **Test users**, add your own Gmail address and save.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URIs: add `https://developers.google.com/oauthplayground`
   - Copy your **`GOOGLE_CLIENT_ID`** and **`GOOGLE_CLIENT_SECRET`**.
5. Open **[Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/)**:
   - Click the **Settings (gear icon)** in the top-right corner.
   - Check **Use your own OAuth credentials** and paste your `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
   - In **Step 1 (Select & authorize APIs)** on the left, paste:
     ```text
     [https://www.googleapis.com/auth/drive.file](https://www.googleapis.com/auth/drive.file)
     ```
   - Click **Authorize APIs**, sign in with your test user Gmail account, and click **Continue**.
   - In **Step 2 (Exchange authorization code for tokens)**, click **Exchange authorization code for tokens** and copy the **`refresh_token`** (`GOOGLE_REFRESH_TOKEN`).

---

### Step 3: Get Free AI Provider Keys

Configure any combination of the providers below (having 2+ enables automatic failover):

1. **Groq (`GROQ_API_KEY`)** — [console.groq.com](https://console.groq.com/keys)
   - Powers fast speech-to-text (`whisper-large-v3-turbo`) and primary chat/tool calls.
2. **Google AI Studio (`GEMINI_API_KEY`)** — [aistudio.google.com](https://aistudio.google.com/app/apikey)
   - Secondary Flash failover.
3. **OpenRouter (`OPENROUTER_API_KEY`)** — [openrouter.ai](https://openrouter.ai/keys)
   - Tertiary `openrouter/free` failover.

---

### Step 4: Deploy via Cloudflare Dashboard

1. Log in to **[Cloudflare Dashboard](https://dash.cloudflare.com/)** → **Compute (Workers) → Create → Create Worker**.
2. Name the Worker (e.g., `telegram-drive-vault`) and click **Deploy**.
3. Click **Edit code**, replace the default code with `src/index.js`, and click **Deploy**.
4. **Bind Workers AI (Required for PDF extraction & backup Whisper):**
   - Go to **Settings → Bindings → Add → Workers AI**, set **Variable name** to `AI`, and save.
5. **Bind Workers KV (Recommended for ~10 ms memory, folder ID locking & OAuth token caching):**
   - Go to **Storage & Databases → KV → Create** and create a namespace named `TELEGRAM_VAULT_KV`.
   - Return to your Worker → **Settings → Bindings → Add → KV Namespace**, set **Variable name** to `CHAT_KV`, select `TELEGRAM_VAULT_KV`, and save.
   - *(If omitted, the Worker falls back to `.chat_history.json` in Google Drive automatically.)*
6. **Add Environment Secrets:**
   - Go to **Settings → Variables and Secrets → Add** (select **Secret** type) and add:
     - `BOT_TOKEN`
     - `ALLOWED_USER_ID`
     - `TG_WEBHOOK_SECRET`
     - `GOOGLE_CLIENT_ID`
     - `GOOGLE_CLIENT_SECRET`
     - `GOOGLE_REFRESH_TOKEN`
     - `GROQ_API_KEY` *(optional if using Gemini/OpenRouter)*
     - `GEMINI_API_KEY` *(optional)*
     - `OPENROUTER_API_KEY` *(optional)*
     - `VAULT_FOLDER_NAME` *(optional plain-text variable; defaults to `Personal_Vault`)*
     - `VAULT_ROOT_ID` *(optional plain-text Google Drive folder ID; printed when you run `/init`)*

#### Verify Worker Health
Open `https://<your-worker-subdomain>.workers.dev/` in a browser. You should see JSON confirming all bindings and secrets are loaded:
```json
{
  "status": "Telegram Drive Vault Online",
  "mode": "single-owner-private",
  "vault_folder": "Personal_Vault",
  "explicit_root_id": false,
  "voice_enabled": true,
  "memory_backend": "Cloudflare-KV",
  "config_check": {
    "AI_BINDING": true,
    "CHAT_KV_BINDING": true,
    "BOT_TOKEN": true,
    "ALLOWED_USER_ID": true,
    "TG_WEBHOOK_SECRET": true,
    "GOOGLE_OAUTH": true,
    "GROQ_API_KEY": true,
    "OPENROUTER_API_KEY": true,
    "GEMINI_API_KEY": true
  }
}
```

---

### Step 5: Register the Telegram Webhook & Bootstrap the Vault

1. Run this `curl` command once (replacing `<BOT_TOKEN>`, `<YOUR_WORKER_URL>`, and `<TG_WEBHOOK_SECRET>`):
   ```bash
   curl -X POST "[https://api.telegram.org/bot](https://api.telegram.org/bot)<BOT_TOKEN>/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{
       "url": "https://<your-worker-subdomain>.workers.dev/",
       "secret_token": "<TG_WEBHOOK_SECRET>"
     }'
   ```
   Expected response: `{"ok":true,"result":true,"description":"Webhook was set"}`.

2. **Initialize Your Empty Google Drive Vault:**
   - Open your private chat with the bot in Telegram and send **`/init`** (or say `"initialize the vault"`).
   - The bot will create the root folder, all taxonomy subfolders (`00_Core`, `00_Databases`, `01_Projects`, `02_Reference`, `03_Inbox`), `_System_Instructions.md`, `_Vault_Index.md`, and empty Markdown database tables—then reply with your `VAULT_ROOT_ID` and a clickable Drive link.
   - *(Optional)* Copy the printed `VAULT_ROOT_ID` into Cloudflare **Settings → Variables and Secrets** so the Worker is permanently pinned to that exact Drive folder ID.

---

## Daily Usage & Commands

| Input / Command | Behavior |
| :--- | :--- |
| `/init` *(or `"initialize the vault"`)* | Idempotently bootstraps the root vault folder, taxonomy directories, `_System_Instructions.md`, `_Vault_Index.md`, and Markdown DB tables, and warms `CHAT_KV`. Safe to re-run without overwriting existing files. |
| `/seedrules` | Overwrites `00_Core/_System_Instructions.md` with the default template (< 1.5s, 0 LLM calls). |
| `/setrules <markdown>` | Overwrites `00_Core/_System_Instructions.md` with your custom rules and refreshes the edge cache. |
| `/rules` | Prints your active `_System_Instructions.md` in Telegram. |
| `/index` | Prints `_Vault_Index.md` (every filed document and its Drive link). |
| `/status` | Displays folder/file counts, root folder ID, active memory backend, and cache health (< 1s, 0 LLM calls). |
| `/clear` *(or `/reset`)* | Clears the rolling multi-turn conversation memory. |
| **Send Single or Batch Files / Photos** | Extracts text, classifies against `_System_Instructions.md`, renames to `YYYY-MM_Title.ext`, uploads to Drive with duplicate-folder reconciliation, updates `00_Databases/*.md`, and logs links in `_Vault_Index.md`. |
| **Send a Voice Note** | Transcribes audio via Whisper and executes the spoken command, question, or database update. |
| **Send a Text Question / Follow-Up** | Uses rolling 8-turn memory (plus swipe-replies) to answer questions, read files, update Markdown tables, or move/rename files. |

---

## Customizing Your Rules (`_System_Instructions.md`)

Everything the classifier and assistant do is governed by `00_Core/_System_Instructions.md`. After running `/init`, open that file directly in Google Drive (or send `/setrules ...` in Telegram) to define your own folders, naming formats, Markdown database schemas, and response preferences.