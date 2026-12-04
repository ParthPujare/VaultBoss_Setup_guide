const clean = (v) => String(v || "").trim();

const DEFAULT_SYSTEM_INSTRUCTIONS = `# Jarvis System Instructions

## 1. Communication & Response Style
- Direct, concise, and factual. Skip filler intros, greetings, and closing fluff.
- Always include clickable Google Drive links when citing files in the vault.
- Never fabricate dates, scores, metrics, or file contents. If a record is missing from the vault, state that clearly.

## 2. Strict Folder Taxonomy
- \`00_Canonical/\` — Master resumes, transcripts, GRE/IELTS scorecards, core SOP drafts, \`_System_Instructions.md\`
- \`00_Databases/\` — Structured Markdown tables (\`Certifications_DB.md\`, \`Projects_DB.md\`, \`Applications_Tracker.md\`, \`LOR_Tracker.md\`)
- \`01_Projects/\` — Technical documentation, architecture specs, and papers (\`AgentShield\`, \`Doc_Verification\`, \`AdaniGreenPredictor\`, \`Hermes_Agent\`)
- \`02_Applications/\` — Roadmaps, professor outreach drafts, LOR packets, internship trackers
- \`03_Inbox/\` — Temporary unclassified items only

## 3. File Naming & Database Routing Rules
- Format all uploaded filenames as \`YYYY-MM_Descriptive_Title.ext\` (preserve original extension).
- Reuse existing folders in the taxonomy above rather than creating new top-level folders.
- Certificates, mark sheets, or GRE/IELTS scorecards -> file in \`00_Canonical/\` and log a row in \`00_Databases/Certifications_DB.md\` (\`| Date | Title | Issuer | Key Details |\`).
- Project reports, papers, or benchmarks -> file in \`01_Projects/<ProjectName>\` and log a row in \`00_Databases/Projects_DB.md\` (\`| Date | Project | Artifact | Key Metrics & Stack |\`).
- Outreach drafts, internship trackers, or LOR docs -> file in \`02_Applications/\` and log a row in \`00_Databases/Applications_Tracker.md\` or \`00_Databases/LOR_Tracker.md\`.

## 4. Academic, Career & MS Timeline Constraints
- **Degree:** B.Tech in AI & ML at DJSCE (graduating May/June 2027).
- **Jan–May 2027 Window:** Target only remote AI/ML engineering internships or remote faculty research assistantships (no college NOC available for on-site roles during final semester).
- **Full-Time Role:** Deloitte Tech Assurance & Auditing starting June/July 2027 (1 year).
- **Graduate Target:** MS in Computer Science / Artificial Intelligence for Fall 2028 intake (applications Oct–Dec 2027).
- **LOR Strategy:** Prioritize professional LORs first (UpSolve Solutions LLP, Ivana Tech LLP); initiate academic LORs with DJSCE faculty after graduation in June 2027.
`;

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response(
        JSON.stringify(
          {
            status: "Jarvis Vault Worker Online",
            voice_enabled: true,
            config_check: {
              AI_BINDING: Boolean(env.AI),
              BOT_TOKEN: Boolean(clean(env.BOT_TOKEN)),
              ALLOWED_USER_ID: Boolean(clean(env.ALLOWED_USER_ID)),
              TG_WEBHOOK_SECRET: Boolean(clean(env.TG_WEBHOOK_SECRET)),
              GOOGLE_OAUTH: Boolean(
                clean(env.GOOGLE_CLIENT_ID) &&
                  clean(env.GOOGLE_CLIENT_SECRET) &&
                  clean(env.GOOGLE_REFRESH_TOKEN)
              ),
              GROQ_API_KEY: Boolean(clean(env.GROQ_API_KEY)),
              OPENROUTER_API_KEY: Boolean(clean(env.OPENROUTER_API_KEY)),
              GEMINI_API_KEY: Boolean(clean(env.GEMINI_API_KEY)),
            },
          },
          null,
          2
        ),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const secret = clean(request.headers.get("X-Telegram-Bot-Api-Secret-Token"));
    const expectedSecret = clean(env.TG_WEBHOOK_SECRET);
    if (!expectedSecret || secret !== expectedSecret) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    const msg = update.message;
    if (!msg || !msg.from) {
      return new Response("OK", { status: 200 });
    }

    if (clean(msg.from.id) !== clean(env.ALLOWED_USER_ID)) {
      return new Response("OK", { status: 200 });
    }

    const startedAt = Date.now();
    ctx.waitUntil(
      runWithHardWatchdog(msg, env, startedAt, 25000).catch(async (err) => {
        console.error("PIPELINE_ERROR:", err.message || err);
        await tgSendHtml(
          clean(env.BOT_TOKEN),
          msg.chat.id,
          `⚠️ <b>Execution Error:</b> <code>${escapeHtml(
            String(err.message || err).slice(0, 700)
          )}</code>`
        );
      })
    );

    return new Response("OK", { status: 200 });
  },
};

async function runWithHardWatchdog(msg, env, startedAt, maxMs) {
  let watchdogTimer;
  const timeoutPromise = new Promise((_, reject) => {
    watchdogTimer = setTimeout(() => {
      reject(
        new Error(
          `Pipeline hit ${Math.round(
            maxMs / 1000
          )}s safety limit before Cloudflare 30s cutoff. Please retry.`
        )
      );
    }, maxMs);
  });

  try {
    await Promise.race([handleTelegramMessage(msg, env, startedAt), timeoutPromise]);
  } finally {
    clearTimeout(watchdogTimer);
  }
}

// ============================================================================
// CORE ORCHESTRATOR
// ============================================================================
async function handleTelegramMessage(msg, env, startedAt) {
  const botToken = clean(env.BOT_TOKEN);
  const chatId = msg.chat.id;
  let text = (msg.text || msg.caption || "").trim();
  const fileObj = extractTelegramFile(msg);
  const voiceObj = extractTelegramVoice(msg);

  const statusMsg = await tgSendHtml(botToken, chatId, "⏳ Initializing...");
  if (!statusMsg?.ok) {
    throw new Error(
      `Telegram API rejected BOT_TOKEN: ${statusMsg?.description || "unknown"}`
    );
  }

  const statusId = statusMsg.result?.message_id;
  const updateStatus = async (html) => {
    if (statusId) await tgEditHtml(botToken, chatId, statusId, html);
  };

  // --------------------------------------------------------------------------
  // VOICE INPUT: Transcribe Telegram Voice Note -> Feed into Orchestrator
  // --------------------------------------------------------------------------
  if (voiceObj) {
    await updateStatus("🎙️ Downloading voice note...");
    const { buffer, mimeType } = await downloadTelegramFile(botToken, voiceObj);

    await updateStatus("🎧 Transcribing voice note...");
    const { transcript, sttProvider } = await transcribeVoiceBuffer(
      env,
      buffer,
      voiceObj.fileName,
      mimeType,
      startedAt
    );

    if (!transcript) {
      throw new Error("Voice transcription returned empty text. Try speaking closer to the mic.");
    }

    text = transcript;
    await updateStatus(
      `🗣️ <i>"${escapeHtml(text)}"</i> <code>[${escapeHtml(sttProvider)}]</code>\n🧠 Accessing vault...`
    );
  }

  const token = await getGoogleAccessToken(env);
  const rootId = await ensureVaultRoot(token);

  // --------------------------------------------------------------------------
  // FAST-PATH 1: Save System Instructions (/seedrules, /setrules, or pasted rules)
  // --------------------------------------------------------------------------
  if (!fileObj && isSaveSystemInstructionsCommand(text)) {
    await updateStatus("✍️ Saving <code>00_Canonical/_System_Instructions.md</code>...");
    const rulesBody = extractSystemInstructionsBody(text);
    const folderId = await ensureFolderPath(token, rootId, "00_Canonical");
    const saved = await upsertMarkdownFile(
      token,
      folderId,
      "_System_Instructions.md",
      rulesBody
    );
    await updateStatus(
      `✅ <b>System Instructions Saved</b>\n` +
        `📁 <b>Path:</b> <code>00_Canonical/_System_Instructions.md</code>\n` +
        `🔗 <a href="${escapeHtml(saved.webViewLink)}">Open in Google Drive</a>`
    );
    return;
  }

  // --------------------------------------------------------------------------
  // FAST-PATH 2: Instant /rules and /index Commands (< 1.5s, 0 LLM turns)
  // --------------------------------------------------------------------------
  if (!fileObj && /^\/rules(@\w+)?$/i.test(text)) {
    const tree = await listVaultTree(token, rootId);
    const rules = await readSystemInstructions(token, tree);
    await sendLongReply(
      botToken,
      chatId,
      statusId,
      rules || "No _System_Instructions.md found yet. Send /seedrules to create the default template."
    );
    return;
  }

  if (!fileObj && /^\/index(@\w+)?$/i.test(text)) {
    const tree = await listVaultTree(token, rootId);
    const index = await readVaultIndex(token, tree);
    await sendLongReply(
      botToken,
      chatId,
      statusId,
      index || "_Vault_Index.md is currently empty."
    );
    return;
  }

  // --------------------------------------------------------------------------
  // BRANCH A: File Upload
  // --------------------------------------------------------------------------
  if (fileObj) {
    await updateStatus(`📥 Downloading <code>${escapeHtml(fileObj.fileName)}</code>...`);
    const { buffer, mimeType } = await downloadTelegramFile(botToken, fileObj);

    await updateStatus(`📄 Extracting text from <code>${escapeHtml(fileObj.fileName)}</code>...`);
    const extractedText = await extractTextFromBuffer(
      buffer,
      fileObj.fileName,
      mimeType,
      env.AI
    );

    await updateStatus("🗂️ Reading vault rules &amp; classifying file...");
    const tree = await listVaultTree(token, rootId);
    const [indexContent, sysInstructions] = await Promise.all([
      readVaultIndex(token, tree),
      readSystemInstructions(token, tree),
    ]);

    const plan = await classifyAndPlanIngestion(
      env,
      fileObj.fileName,
      mimeType,
      extractedText,
      text,
      tree,
      indexContent,
      sysInstructions,
      startedAt
    );

    await updateStatus(
      `☁️ Filing into <code>${escapeHtml(plan.folderPath)}/${escapeHtml(
        plan.cleanFilename
      )}</code>...`
    );
    const targetFolderId = await ensureFolderPath(token, rootId, plan.folderPath);
    const uploaded = await uploadBinaryToDrive(
      token,
      targetFolderId,
      plan.cleanFilename,
      mimeType,
      buffer
    );

    if (plan.dbFilename && plan.dbHeader && plan.dbRow) {
      await updateStatus(`📊 Updating <code>00_Databases/${escapeHtml(plan.dbFilename)}</code>...`);
      const dbFolderId = await ensureFolderPath(token, rootId, "00_Databases");
      await appendRowToMarkdownDB(
        token,
        dbFolderId,
        plan.dbFilename,
        plan.dbHeader,
        plan.dbRow
      );
    }

    const today = new Date().toISOString().slice(0, 10);
    const safeSummary = plan.summary.replace(/\|/g, "-").replace(/\n/g, " ");
    const indexRow = `| ${today} | [${plan.cleanFilename}](${uploaded.webViewLink}) | ${plan.folderPath} | ${safeSummary} |`;
    await appendRowToMarkdownDB(
      token,
      rootId,
      "_Vault_Index.md",
      "| Date | File | Folder | Summary |\n| :--- | :--- | :--- | :--- |",
      indexRow
    );

    const dbLine = plan.dbFilename
      ? `\n📊 <b>DB Updated:</b> <code>00_Databases/${escapeHtml(plan.dbFilename)}</code>`
      : "";

    await updateStatus(
      `✅ <b>Filed Successfully</b>\n` +
        `📁 <b>Path:</b> <code>${escapeHtml(plan.folderPath)}/${escapeHtml(
          plan.cleanFilename
        )}</code>\n` +
        `📝 <b>Summary:</b> ${escapeHtml(plan.summary)}${dbLine}\n` +
        `🔗 <a href="${escapeHtml(uploaded.webViewLink)}">Open in Google Drive</a>`
    );
    return;
  }

  // --------------------------------------------------------------------------
  // BRANCH B: Natural Language Question / Task (Typed or Transcribed Voice)
  // --------------------------------------------------------------------------
  if (!text) {
    await updateStatus("Send any question, voice note, task, or drop a file/photo to organize it.");
    return;
  }

  if (!voiceObj) {
    await updateStatus("🧠 Loading vault rules &amp; reasoning...");
  }

  const tree = await listVaultTree(token, rootId);
  const [indexContent, sysInstructions] = await Promise.all([
    readVaultIndex(token, tree),
    readSystemInstructions(token, tree),
  ]);

  const systemPrompt = `You are Jarvis, a private personal vault assistant connected to the user's Google Drive ("Jarvis_Vault").
Current Date: ${new Date().toISOString().slice(0, 10)}

SYSTEM INSTRUCTIONS (00_Canonical/_System_Instructions.md — STRICTLY FOLLOW THESE):
${sysInstructions || "(No _System_Instructions.md found yet.)"}

LIVE VAULT TREE (IDs, names, paths, links):
${JSON.stringify(tree, null, 2)}

MASTER INDEX (_Vault_Index.md):
${indexContent || "(Vault is currently empty)"}

CORE OPERATIONAL RULES:
1. Follow the SYSTEM INSTRUCTIONS above on taxonomy, naming, tone, and constraints.
2. Answer directly and concisely using verified facts from the vault. Include Google Drive links when referencing specific files.
3. Call 'read_file' whenever you need exact details from a Markdown database, resume, or PDF before answering.
4. Call 'write_markdown_file' to create or update Markdown databases, trackers, or notes.
5. Call 'move_or_rename_file' if the user asks to relocate or rename an existing file in the vault.
6. Never fabricate file contents, dates, or scores. If something is not in the vault, say so clearly.`;

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: text },
  ];

  const tools = getAgentTools();
  let finalReply = "";
  const completedActions = [];

  for (let turn = 0; turn < 4; turn++) {
    if (Date.now() - startedAt > 21000) {
      finalReply =
        completedActions.length > 0
          ? `✅ Completed:\n${completedActions.join("\n")}`
          : "⚠️ AI provider took too long (>21s). Please retry.";
      break;
    }

    const { message, provider } = await callLLMWithFailover(
      env,
      messages,
      tools,
      { temperature: 0.2, maxTokens: 1000 },
      startedAt
    );
    messages.push(message);

    if (message.tool_calls && message.tool_calls.length > 0) {
      const tc = message.tool_calls[0];
      const args = safeJsonParse(tc.function.arguments) || {};
      let toolOutput = "";

      if (tc.function.name === "list_vault_files") {
        await updateStatus(`🔍 Scanning vault tree (${escapeHtml(provider)})...`);
        const freshTree = await listVaultTree(token, rootId);
        toolOutput = JSON.stringify(freshTree);
      } else if (tc.function.name === "read_file") {
        const target = tree.find((f) => f.id === args.file_id);
        await updateStatus(
          `📖 Reading <code>${escapeHtml(target?.name || "file")}</code> (${escapeHtml(
            provider
          )})...`
        );
        toolOutput = await readDriveFileText(
          token,
          args.file_id,
          target?.mimeType || "text/plain",
          env.AI
        );
      } else if (tc.function.name === "write_markdown_file") {
        await updateStatus(
          `✍️ Saving <code>${escapeHtml(args.folder_path)}/${escapeHtml(
            args.filename
          )}</code> (${escapeHtml(provider)})...`
        );
        const folderId = await ensureFolderPath(token, rootId, args.folder_path);
        const saved = await upsertMarkdownFile(
          token,
          folderId,
          args.filename,
          args.content
        );
        completedActions.push(`• Saved ${args.folder_path}/${args.filename}: ${saved.webViewLink}`);
        toolOutput = JSON.stringify({
          status: "saved",
          name: saved.name,
          link: saved.webViewLink,
        });
      } else if (tc.function.name === "move_or_rename_file") {
        await updateStatus(`📦 Moving/renaming file (${escapeHtml(provider)})...`);
        const moved = await moveOrRenameDriveFile(
          token,
          rootId,
          args.file_id,
          args.new_folder_path,
          args.new_name
        );
        completedActions.push(`• Updated ${moved.name || args.file_id}`);
        toolOutput = JSON.stringify(moved);
      } else {
        toolOutput = JSON.stringify({ error: "Unknown tool" });
      }

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: String(toolOutput).slice(0, 10000),
      });
      continue;
    }

    finalReply = message.content || "Done.";
    break;
  }

  if (!finalReply) {
    finalReply =
      completedActions.length > 0
        ? `✅ Completed:\n${completedActions.join("\n")}`
        : "⚠️ Reached maximum reasoning steps without a final answer.";
  }

  const formattedReply = voiceObj
    ? `🎙️ "${text}"\n\n${finalReply}`
    : finalReply;

  await sendLongReply(botToken, chatId, statusId, formattedReply);
}

// ============================================================================
// VOICE TRANSCRIPTION (GROQ WHISPER TURBO -> CLOUDFLARE WORKERS AI WHISPER)
// ============================================================================
async function transcribeVoiceBuffer(env, buffer, fileName, mimeType, startedAt) {
  const errors = [];
  const groqKey = clean(env.GROQ_API_KEY);

  // 1. Primary: Groq whisper-large-v3-turbo (~0.5s, dedicated 28,800s/day free audio quota)
  if (groqKey && Date.now() - startedAt < 18000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const form = new FormData();
      form.append(
        "file",
        new Blob([buffer], { type: mimeType || "audio/ogg" }),
        fileName || "voice.ogg"
      );
      form.append("model", "whisper-large-v3-turbo");
      form.append("response_format", "json");

      const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${groqKey}` },
        body: form,
        signal: controller.signal,
      });

      const raw = await res.text();
      if (res.ok) {
        const data = JSON.parse(raw);
        if (data?.text && data.text.trim()) {
          return { transcript: data.text.trim(), sttProvider: "Groq-Whisper" };
        }
      } else {
        errors.push(`Groq-Whisper ${res.status}: ${raw.slice(0, 80)}`);
      }
    } catch (err) {
      errors.push(`Groq-Whisper ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // 2. Fallback: Cloudflare Workers AI Edge Whisper (env.AI)
  if (env.AI && Date.now() - startedAt < 21000) {
    try {
      const res = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
        audio: arrayBufferToBase64(buffer),
      });
      if (res?.text && res.text.trim()) {
        return { transcript: res.text.trim(), sttProvider: "CF-Whisper-Turbo" };
      }
    } catch (err) {
      errors.push(`CF-Whisper-Turbo: ${String(err.message || err).slice(0, 70)}`);
    }

    try {
      const res = await env.AI.run("@cf/openai/whisper", {
        audio: [...new Uint8Array(buffer)],
      });
      if (res?.text && res.text.trim()) {
        return { transcript: res.text.trim(), sttProvider: "CF-Whisper" };
      }
    } catch (err) {
      errors.push(`CF-Whisper: ${String(err.message || err).slice(0, 70)}`);
    }
  }

  throw new Error(`Voice transcription failed -> ${errors.join(" | ") || "No STT engine available"}`);
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isSaveSystemInstructionsCommand(text) {
  return (
    /^\/seedrules(@\w+)?$/i.test(text) ||
    /^\/setrules(@\w+)?\s+/i.test(text) ||
    (/write_markdown_file/i.test(text) && /_System_Instructions\.md/i.test(text)) ||
    /^#\s*Jarvis System Instructions/i.test(text)
  );
}

function extractSystemInstructionsBody(text) {
  if (/^\/seedrules(@\w+)?$/i.test(text)) {
    return DEFAULT_SYSTEM_INSTRUCTIONS.trim();
  }
  if (/^\/setrules(@\w+)?\s+/i.test(text)) {
    return text.replace(/^\/setrules(@\w+)?\s+/i, "").trim();
  }
  const headingIdx = text.indexOf("# Jarvis System Instructions");
  if (headingIdx !== -1) {
    return text.slice(headingIdx).trim();
  }
  const splitIdx = text.indexOf("\n\n");
  return (splitIdx !== -1 ? text.slice(splitIdx + 2) : text).trim();
}

// ============================================================================
// SINGLE-PASS FILE INGESTION CLASSIFIER
// ============================================================================
async function classifyAndPlanIngestion(
  env,
  origName,
  mimeType,
  extractedText,
  userCaption,
  tree,
  indexContent,
  sysInstructions,
  startedAt
) {
  const prompt = `Classify this uploaded file and decide where to file and index it in Google Drive.

SYSTEM INSTRUCTIONS (00_Canonical/_System_Instructions.md — STRICTLY FOLLOW THESE RULES):
${(sysInstructions || DEFAULT_SYSTEM_INSTRUCTIONS).slice(0, 3000)}

ORIGINAL FILENAME: ${origName}
MIME TYPE: ${mimeType}
USER CAPTION / INSTRUCTIONS: ${userCaption || "(None — auto-organize strictly according to System Instructions above)"}

EXISTING FOLDERS & FILES IN VAULT:
${JSON.stringify(tree.map((t) => ({ path: t.path, name: t.name })).slice(0, 40), null, 2)}

CURRENT MASTER INDEX:
${(indexContent || "").slice(0, 1500)}

EXTRACTED FILE CONTENT (truncated to 4,500 chars):
${(extractedText || "(No selectable text)").slice(0, 4500)}

Return ONLY valid raw JSON (no markdown fences, no extra prose) with these exact keys:
{
  "folderPath": "Relative path following System Instructions (e.g. 00_Canonical or 01_Projects/AgentShield)",
  "cleanFilename": "YYYY-MM_Descriptive_Title.ext keeping the original extension",
  "summary": "1-sentence concrete summary of key facts, scores, dates, or entities",
  "dbFilename": "Optional Markdown DB filename in 00_Databases matching System Instructions (empty string if not applicable)",
  "dbHeader": "Markdown table header + separator if dbFilename is set, e.g. | Date | Title | Issuer | Key Details |\\n| :--- | :--- | :--- | :--- |",
  "dbRow": "Single Markdown table row matching dbHeader if dbFilename is set"
}`;

  const { message } = await callLLMWithFailover(
    env,
    [
      {
        role: "system",
        content: "You are a strict JSON filing engine. Output ONLY valid JSON with no code fences.",
      },
      { role: "user", content: prompt },
    ],
    null,
    { temperature: 0.1, maxTokens: 700 },
    startedAt
  );

  const parsed = safeJsonParse(message.content) || {};
  const extMatch = origName.match(/(\.[a-zA-Z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : "";
  const safeCleanName = (parsed.cleanFilename || origName).replace(/[\/\\:*?"<>|]/g, "_");

  return {
    folderPath: (parsed.folderPath || "03_Inbox").replace(/^\/+|\/+$/g, ""),
    cleanFilename:
      ext && !safeCleanName.toLowerCase().endsWith(ext.toLowerCase())
        ? `${safeCleanName}${ext}`
        : safeCleanName,
    summary: parsed.summary || `Uploaded ${origName}`,
    dbFilename: parsed.dbFilename || "",
    dbHeader: parsed.dbHeader || "",
    dbRow: parsed.dbRow || "",
  };
}

// ============================================================================
// SELF-HEALING MULTI-PROVIDER LLM RELAY
// ============================================================================
async function callLLMWithFailover(env, messages, tools, options = {}, startedAt = Date.now()) {
  const providers = [
    {
      name: "Groq",
      url: "https://api.groq.com/openai/v1/chat/completions",
      key: clean(env.GROQ_API_KEY),
      model: "openai/gpt-oss-120b",
      discoverType: "groq",
    },
    {
      name: "Gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      key: clean(env.GEMINI_API_KEY),
      model: "gemini-flash-latest",
      discoverType: "gemini",
    },
    {
      name: "OpenRouter",
      url: "https://openrouter.ai/api/v1/chat/completions",
      key: clean(env.OPENROUTER_API_KEY),
      model: "openrouter/free",
      isOpenRouter: true,
      extraHeaders: {
        "HTTP-Referer": "https://jarvis-vault.workers.dev",
        "X-Title": "Jarvis Vault",
      },
    },
  ];

  const cleanMessages = messages.map((m) => {
    const out = { role: m.role, content: m.content ?? "" };
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    return out;
  });

  const errors = [];

  for (const p of providers) {
    if (!p.key) continue;

    const remainingMs = 23000 - (Date.now() - startedAt);
    if (remainingMs < 2000) {
      errors.push("23s budget reached");
      break;
    }

    let activeModel = p.model;
    const attempts = p.discoverType ? 2 : 1;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const hopTimeout = Math.min(9500, Math.max(2500, 23000 - (Date.now() - startedAt)));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), hopTimeout);

      try {
        const body = {
          model: activeModel,
          messages: cleanMessages,
          temperature: options.temperature ?? 0.2,
          max_tokens: p.isOpenRouter ? 2400 : (options.maxTokens ?? 700),
        };
        if (p.isOpenRouter) {
          body.reasoning = { effort: "low", exclude: true };
        }
        if (tools && tools.length > 0) {
          body.tools = tools;
          body.tool_choice = "auto";
        }

        const res = await fetch(p.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${p.key}`,
            ...(p.extraHeaders || {}),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        const rawBody = await res.text();

        if (!res.ok) {
          let shortMsg = res.statusText;
          try {
            const parsedErr = JSON.parse(rawBody);
            shortMsg =
              parsedErr?.error?.message ||
              (Array.isArray(parsedErr) && parsedErr[0]?.error?.message) ||
              shortMsg;
          } catch {
            if (rawBody) shortMsg = rawBody.slice(0, 80);
          }

          if (p.discoverType === "groq" && res.status === 404 && attempt === 0) {
            const discovered = await resolveGroqChatModel(p.key, activeModel);
            if (discovered && discovered !== activeModel) {
              activeModel = discovered;
              continue;
            }
          }

          if (
            p.discoverType === "gemini" &&
            (res.status === 404 || res.status === 503 || res.status === 429) &&
            attempt === 0
          ) {
            const discovered = await resolveGeminiFlashModel(p.key, activeModel);
            if (discovered && discovered !== activeModel) {
              activeModel = discovered;
              continue;
            }
          }

          errors.push(`${p.name}(${activeModel}) ${res.status}: ${String(shortMsg).slice(0, 65)}`);
          break;
        }

        const data = JSON.parse(rawBody);
        const choice = data?.choices?.[0]?.message;
        if (!choice || (!choice.content && !(choice.tool_calls && choice.tool_calls.length > 0))) {
          errors.push(`${p.name} empty content`);
          break;
        }

        return { message: choice, provider: `${p.name}:${activeModel}` };
      } catch (err) {
        errors.push(
          `${p.name} ${err.name === "AbortError" ? `timeout(${hopTimeout}ms)` : err.message}`
        );
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  if (env.AI && Date.now() - startedAt < 23500) {
    const cfModels = [
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      "@cf/meta/llama-3.1-8b-instruct-fast",
    ];
    for (const cfModel of cfModels) {
      try {
        const cfRes = await env.AI.run(cfModel, {
          messages: cleanMessages,
          temperature: options.temperature ?? 0.2,
          max_tokens: options.maxTokens ?? 700,
        });
        const textOut =
          cfRes?.choices?.[0]?.message?.content ||
          (typeof cfRes?.response === "string" ? cfRes.response : "");
        if (textOut) {
          return {
            message: { role: "assistant", content: textOut },
            provider: "WorkersAI",
          };
        }
      } catch (cfErr) {
        errors.push(`WorkersAI(${cfModel}): ${String(cfErr.message || cfErr).slice(0, 60)}`);
      }
    }
  }

  throw new Error(`All AI providers failed -> ${errors.join(" | ") || "No API keys set"}`);
}

async function resolveGroqChatModel(apiKey, excludeModel) {
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const models = (data.data || [])
      .map((m) => m.id)
      .filter(
        (id) =>
          id &&
          id !== excludeModel &&
          !/whisper|guard|tts|safeguard|orpheus|playai/i.test(id)
      );
    if (models.length === 0) return null;
    return (
      models.find((id) => /gpt-oss-120b|llama-4|qwen|gpt-oss-20b|kimi/i.test(id)) || models[0]
    );
  } catch {
    return null;
  }
}

async function resolveGeminiFlashModel(apiKey, excludeModel) {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(
        apiKey
      )}`
    );
    if (!res.ok) return null;
    const data = await res.json();
    const candidates = (data.models || [])
      .map((m) => ({
        id: m.name.replace(/^models\//, ""),
        methods: m.supportedGenerationMethods || [],
      }))
      .filter(
        (m) =>
          m.id !== excludeModel &&
          m.methods.includes("generateContent") &&
          /flash/i.test(m.id) &&
          !/image|audio|tts|thinking|exp|2\.0-flash-exp/i.test(m.id)
      );
    if (candidates.length > 0) {
      return candidates[candidates.length - 1].id;
    }
  } catch {
    return null;
  }
  return null;
}

function getAgentTools() {
  return [
    {
      type: "function",
      function: {
        name: "list_vault_files",
        description: "List all folders and files inside Jarvis_Vault on Google Drive.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read the text content of a Markdown database, note, or PDF file by file_id.",
        parameters: {
          type: "object",
          properties: {
            file_id: { type: "string", description: "Google Drive file ID from the vault tree." },
          },
          required: ["file_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "write_markdown_file",
        description: "Create or update a Markdown database table or note inside Jarvis_Vault.",
        parameters: {
          type: "object",
          properties: {
            folder_path: {
              type: "string",
              description: "Relative folder path, e.g. 00_Canonical or 00_Databases",
            },
            filename: {
              type: "string",
              description: "Filename ending in .md, e.g. _System_Instructions.md",
            },
            content: { type: "string", description: "Full Markdown content to save." },
          },
          required: ["folder_path", "filename", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "move_or_rename_file",
        description: "Move an existing file to another folder path and/or rename it in Google Drive.",
        parameters: {
          type: "object",
          properties: {
            file_id: { type: "string", description: "Google Drive file ID to move or rename." },
            new_folder_path: {
              type: "string",
              description: "Optional new relative folder path inside Jarvis_Vault.",
            },
            new_name: { type: "string", description: "Optional new filename." },
          },
          required: ["file_id"],
        },
      },
    },
  ];
}

// ============================================================================
// GOOGLE DRIVE REST API HELPERS (drive.file SCOPE)
// ============================================================================
async function getGoogleAccessToken(env) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clean(env.GOOGLE_CLIENT_ID),
      client_secret: clean(env.GOOGLE_CLIENT_SECRET),
      refresh_token: clean(env.GOOGLE_REFRESH_TOKEN),
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`Google OAuth failed: ${data.error_description || data.error || "unknown"}`);
  }
  return data.access_token;
}

async function ensureVaultRoot(token) {
  const q = encodeURIComponent(
    "name = 'Jarvis_Vault' and mimeType = 'application/vnd.google-apps.folder' and trashed = false"
  );
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const data = await res.json();
  if (data.files && data.files.length > 0) {
    return data.files[0].id;
  }

  const createRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: "Jarvis_Vault",
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  const created = await createRes.json();
  return created.id;
}

async function ensureFolderPath(token, rootId, pathStr) {
  const parts = pathStr.split("/").map((s) => s.trim()).filter(Boolean);
  let parentId = rootId;

  for (const part of parts) {
    const escaped = part.replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `name = '${escaped}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();

    if (data.files && data.files.length > 0) {
      parentId = data.files[0].id;
    } else {
      const createRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: part,
          mimeType: "application/vnd.google-apps.folder",
          parents: [parentId],
        }),
      });
      const created = await createRes.json();
      parentId = created.id;
    }
  }
  return parentId;
}

async function listVaultTree(token, rootId) {
  const q = encodeURIComponent("trashed = false");
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=1000&fields=files(id,name,mimeType,parents,modifiedTime,webViewLink)`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const data = await res.json();
  const files = data.files || [];
  const byId = new Map(files.map((f) => [f.id, f]));

  const buildPath = (file) => {
    const segments = [];
    let curr = file;
    let guard = 0;
    while (curr && curr.id !== rootId && guard < 12) {
      segments.unshift(curr.name);
      const pId = curr.parents?.[0];
      curr = pId ? byId.get(pId) : null;
      guard++;
    }
    return segments.join("/");
  };

  return files
    .filter((f) => f.id !== rootId)
    .map((f) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      path: buildPath(f),
      modifiedTime: f.modifiedTime,
      webViewLink: f.webViewLink,
    }));
}

async function readVaultIndex(token, tree) {
  const idxFile = tree.find(
    (f) => f.name === "_Vault_Index.md" && f.path === "_Vault_Index.md"
  );
  if (!idxFile) return "";
  return await readDriveFileText(token, idxFile.id, "text/markdown", null);
}

async function readSystemInstructions(token, tree) {
  const sysFile =
    tree.find((f) => f.path === "00_Canonical/_System_Instructions.md") ||
    tree.find((f) => f.name === "_System_Instructions.md");
  if (!sysFile) return "";
  return await readDriveFileText(token, sysFile.id, "text/markdown", null);
}

async function readDriveFileText(token, fileId, mimeType, aiBinding) {
  if (mimeType === "application/vnd.google-apps.document") {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=text/plain`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    return await res.text();
  }

  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType.includes("markdown")
  ) {
    return await res.text();
  }

  const buf = await res.arrayBuffer();
  return await extractTextFromBuffer(buf, "document.pdf", mimeType, aiBinding);
}

async function uploadBinaryToDrive(token, folderId, filename, mimeType, arrayBuffer) {
  const boundary = "-------JarvisBoundary987654321";
  const metadata = JSON.stringify({
    name: filename,
    parents: [folderId],
  });

  const encoder = new TextEncoder();
  const part1 = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType || "application/octet-stream"}\r\n\r\n`
  );
  const part2 = new Uint8Array(arrayBuffer);
  const part3 = encoder.encode(`\r\n--${boundary}--`);

  const combined = new Uint8Array(part1.length + part2.length + part3.length);
  combined.set(part1, 0);
  combined.set(part2, part1.length);
  combined.set(part3, part1.length + part2.length);

  const res = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: combined,
    }
  );
  return await res.json();
}

async function upsertMarkdownFile(token, folderId, filename, content) {
  const escaped = filename.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `name = '${escaped}' and '${folderId}' in parents and trashed = false`
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const searchData = await searchRes.json();

  if (searchData.files && searchData.files.length > 0) {
    const fileId = searchData.files[0].id;
    const patchRes = await fetch(
      `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id,name,webViewLink`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "text/markdown; charset=UTF-8",
        },
        body: content,
      }
    );
    return await patchRes.json();
  }

  const encoder = new TextEncoder();
  return await uploadBinaryToDrive(
    token,
    folderId,
    filename,
    "text/markdown",
    encoder.encode(content).buffer
  );
}

async function appendRowToMarkdownDB(token, folderId, filename, headerBlock, newRow) {
  const escaped = filename.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `name = '${escaped}' and '${folderId}' in parents and trashed = false`
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const searchData = await searchRes.json();

  let updatedContent = "";
  if (searchData.files && searchData.files.length > 0) {
    const existing = await readDriveFileText(
      token,
      searchData.files[0].id,
      "text/markdown",
      null
    );
    updatedContent = `${existing.trim()}\n${newRow.trim()}\n`;
  } else {
    const title = filename.replace(/\.md$/i, "").replace(/_/g, " ");
    updatedContent = `# ${title}\n\n${headerBlock.trim()}\n${newRow.trim()}\n`;
  }

  return await upsertMarkdownFile(token, folderId, filename, updatedContent);
}

async function moveOrRenameDriveFile(token, rootId, fileId, newFolderPath, newName) {
  const metaRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,parents`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const meta = await metaRes.json();
  if (!meta.id) return { error: "File not found" };

  const params = new URLSearchParams({ fields: "id,name,webViewLink" });
  if (newFolderPath) {
    const targetFolderId = await ensureFolderPath(token, rootId, newFolderPath);
    params.set("addParents", targetFolderId);
    if (meta.parents && meta.parents.length > 0) {
      params.set("removeParents", meta.parents.join(","));
    }
  }

  const patchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`,
    {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(newName ? { name: newName } : {}),
    }
  );
  return await patchRes.json();
}

// ============================================================================
// TEXT EXTRACTION & TELEGRAM HELPERS
// ============================================================================
async function extractTextFromBuffer(buffer, fileName, mimeType, aiBinding) {
  if (
    mimeType.startsWith("text/") ||
    fileName.endsWith(".md") ||
    fileName.endsWith(".txt") ||
    fileName.endsWith(".csv")
  ) {
    return new TextDecoder().decode(buffer);
  }

  if (aiBinding) {
    try {
      const converted = await aiBinding.toMarkdown({
        name: fileName,
        blob: new Blob([buffer], { type: mimeType || "application/pdf" }),
      });
      const item = Array.isArray(converted) ? converted[0] : converted;
      if (item && item.data) return item.data;
    } catch {
      // Fallback for unsupported binary formats
    }
  }

  return `(Binary file: ${fileName}, MIME type: ${mimeType})`;
}

function extractTelegramFile(msg) {
  if (msg.document) {
    return {
      fileId: msg.document.file_id,
      fileName: msg.document.file_name || "document.pdf",
      mimeType: msg.document.mime_type || "application/pdf",
    };
  }
  if (msg.photo && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    return {
      fileId: largest.file_id,
      fileName: `photo_${Date.now()}.jpg`,
      mimeType: "image/jpeg",
    };
  }
  return null;
}

function extractTelegramVoice(msg) {
  if (msg.voice) {
    return {
      fileId: msg.voice.file_id,
      fileName: `voice_${Date.now()}.ogg`,
      mimeType: msg.voice.mime_type || "audio/ogg",
    };
  }
  return null;
}

async function downloadTelegramFile(botToken, fileObj) {
  const metaRes = await fetch(
    `https://api.telegram.org/bot${botToken}/getFile?file_id=${fileObj.fileId}`
  );
  const meta = await metaRes.json();
  if (!meta.ok || !meta.result?.file_path) {
    throw new Error("Telegram file download failed (files must be under 20 MB).");
  }
  const fileRes = await fetch(
    `https://api.telegram.org/file/bot${botToken}/${meta.result.file_path}`
  );
  const buffer = await fileRes.arrayBuffer();
  return { buffer, mimeType: fileObj.mimeType };
}

async function tgSendHtml(botToken, chatId, html) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: html.slice(0, 4096),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  return await res.json();
}

async function tgEditHtml(botToken, chatId, messageId, html) {
  await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      message_id: messageId,
      text: html.slice(0, 4096),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
}

async function sendLongReply(botToken, chatId, firstMsgId, fullText) {
  const chunks = [];
  for (let i = 0; i < fullText.length; i += 4000) {
    chunks.push(fullText.slice(i, i + 4000));
  }
  if (chunks.length === 0) chunks.push("Done.");

  if (firstMsgId) {
    await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: firstMsgId,
        text: chunks[0],
        disable_web_page_preview: true,
      }),
    });
  } else {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunks[0],
        disable_web_page_preview: true,
      }),
    });
  }

  for (let i = 1; i < chunks.length; i++) {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunks[i],
        disable_web_page_preview: true,
      }),
    });
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonParse(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    const cleaned = str.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(cleaned.slice(start, end + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}