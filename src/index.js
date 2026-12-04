const clean = (v) => String(v || "").trim();

const DEFAULT_SYSTEM_INSTRUCTIONS = `# Vault System Instructions

## 1. Communication & Response Style
- Direct, concise, and factual. Skip filler intros, greetings, and closing fluff.
- Always include clickable Google Drive links when citing files in the vault.
- Never fabricate dates, numbers, or file contents. If a record is missing from the vault, state that clearly.

## 2. Prerequisite System Folders (Reserved)
- \`00_Core/\` — Reserved strictly for \`_System_Instructions.md\`, system configs, and core templates (do NOT dump certificates or general files here).
- \`00_Databases/\` — Structured Markdown database tables (\`Certificates_DB.md\`, \`Projects_DB.md\`, \`Notes_Tracker.md\`, or new \`<Category>_DB.md\` tables).

## 3. Dynamic Category & Sub-Category Architecture
- Organize all user files into a clean, 2-level human- and agent-navigable hierarchy outside \`00_Core/\` and \`00_Databases/\`:
  - \`01_Certificates/<Domain>/\` — Course completions, hackathons, workshops, credentials (e.g., \`01_Certificates/Blockchain\`, \`01_Certificates/AI_and_ML\`, \`01_Certificates/Cybersecurity\`).
  - \`02_Projects/<Project_Name>/\` — Project specs, architecture docs, reports, and deliverables.
  - \`03_Reference/<Topic>/\` — Guides, articles, manuals, and saved reference material.
  - \`04_<Category>/<Subcategory>/\` — Create a new numbered top-level category and subcategory automatically whenever a document belongs to a distinct domain (e.g., \`04_Finance/Receipts\`, \`04_Academic/Transcripts\`).
- **Category Reuse Rule:** Always check existing folders in the vault first. If a semantically matching category or subcategory already exists, reuse that exact folder path instead of creating a near-duplicate.

## 4. File Naming & Database Logging Rules
- Format all uploaded filenames as \`YYYY-MM_Descriptive_Title.ext\` (preserve original extension).
- Certificates -> file in \`01_Certificates/<Domain>/\` and log a row in \`00_Databases/Certificates_DB.md\` (\`| Date | Title | Issuer | Category | Key Details |\`).
- Project artifacts -> file in \`02_Projects/<Project_Name>/\` and log a row in \`00_Databases/Projects_DB.md\` (\`| Date | Project | Artifact | Summary |\`).
- Reference material -> file in \`03_Reference/<Topic>/\` and log a row in \`00_Databases/Notes_Tracker.md\` (\`| Date | Topic | File | Summary |\`).
- New dynamic categories -> file in \`04_<Category>/<Subcategory>/\` and log a row in \`00_Databases/<Category>_DB.md\`.
`;

// Prerequisite backbone folders created by /init; domain categories are created dynamically
const PREREQUISITE_FOLDERS = ["00_Core", "00_Databases"];

const SEED_FILES = [
  {
    folderPath: "00_Core",
    filename: "_System_Instructions.md",
    content: `${DEFAULT_SYSTEM_INSTRUCTIONS.trim()}\n`,
  },
  {
    folderPath: "",
    filename: "_Vault_Index.md",
    content:
      "# Vault Index\n\n| Date | File | Folder | Summary |\n| :--- | :--- | :--- | :--- |\n",
  },
  {
    folderPath: "00_Databases",
    filename: "Certificates_DB.md",
    content:
      "# Certificates DB\n\n| Date | Title | Issuer | Category | Key Details |\n| :--- | :--- | :--- | :--- | :--- |\n",
  },
  {
    folderPath: "00_Databases",
    filename: "Projects_DB.md",
    content:
      "# Projects DB\n\n| Date | Project | Artifact | Summary |\n| :--- | :--- | :--- | :--- |\n",
  },
  {
    folderPath: "00_Databases",
    filename: "Notes_Tracker.md",
    content:
      "# Notes Tracker\n\n| Date | Topic | File | Summary |\n| :--- | :--- | :--- | :--- |\n",
  },
];

// Isolate-level caches for single-owner fast reuse across warm invocations
let isolateTokenCache = { token: "", expiresAt: 0 };
let isolateRootCache = { vaultKey: "", rootId: "" };
const isolateFolderCache = new Map();
const processedUpdates = new Set();

export default {
  async fetch(request, env, ctx) {
    const vaultName = clean(env.VAULT_FOLDER_NAME) || "Personal_Vault";
    const explicitRootId = clean(env.VAULT_ROOT_ID);

    if (request.method === "GET") {
      return new Response(
        JSON.stringify(
          {
            status: "Telegram Drive Vault Online",
            mode: "single-owner-private",
            vault_folder: vaultName,
            explicit_root_id: Boolean(explicitRootId),
            voice_enabled: true,
            memory_backend: env.CHAT_KV ? "Cloudflare-KV" : "Google-Drive-Fallback",
            config_check: {
              AI_BINDING: Boolean(env.AI),
              CHAT_KV_BINDING: Boolean(env.CHAT_KV),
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

    // Deduplicate Telegram webhook retries
    if (update.update_id !== undefined) {
      if (processedUpdates.has(update.update_id)) {
        return new Response("OK", { status: 200 });
      }
      processedUpdates.add(update.update_id);
      if (processedUpdates.size > 200) {
        const oldest = processedUpdates.values().next().value;
        processedUpdates.delete(oldest);
      }
    }

    const msg = update.message;
    if (!msg || !msg.from) {
      return new Response("OK", { status: 200 });
    }

    // Strict single-owner private chat lock
    if (
      msg.chat?.type !== "private" ||
      clean(msg.from.id) !== clean(env.ALLOWED_USER_ID)
    ) {
      return new Response("OK", { status: 200 });
    }

    const startedAt = Date.now();
    ctx.waitUntil(
      runWithHardWatchdog(msg, env, vaultName, explicitRootId, startedAt, 25000).catch(
        async (err) => {
          console.error("PIPELINE_ERROR:", err.message || err);
          await tgSendHtml(
            clean(env.BOT_TOKEN),
            msg.chat.id,
            `⚠️ <b>Execution Error:</b> <code>${escapeHtml(
              String(err.message || err).slice(0, 700)
            )}</code>`
          );
        }
      )
    );

    return new Response("OK", { status: 200 });
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runWithHardWatchdog(msg, env, vaultName, explicitRootId, startedAt, maxMs) {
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
    await Promise.race([
      handleOwnerMessage(msg, env, vaultName, explicitRootId, startedAt),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(watchdogTimer);
  }
}

// ============================================================================
// SINGLE-OWNER CORE ORCHESTRATOR
// ============================================================================
async function handleOwnerMessage(msg, env, vaultName, explicitRootId, startedAt) {
  const botToken = clean(env.BOT_TOKEN);
  const chatId = msg.chat.id;
  let text = (msg.text || msg.caption || "").trim();
  const repliedText = (
    msg.reply_to_message?.text ||
    msg.reply_to_message?.caption ||
    ""
  ).trim();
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

  // Stagger concurrent batch uploads so KV caches warm before parallel Drive writes
  if (msg.media_group_id) {
    const slot = Number(msg.message_id || 0) % 8;
    if (slot > 0) {
      await sleep(slot * 600);
    }
  }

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

  const token = await getCachedGoogleAccessToken(env);

  // --------------------------------------------------------------------------
  // FAST-PATH 0A: Initialize / Bootstrap Empty Vault (/init)
  // --------------------------------------------------------------------------
  if (!fileObj && isInitVaultCommand(text)) {
    await updateStatus(`🏗️ Initializing vault <code>${escapeHtml(vaultName)}</code>...`);
    const summary = await initializeVaultStructure(env, token, vaultName, explicitRootId);
    const createdLine =
      summary.createdItems.length > 0
        ? `\n✨ <b>Created:</b> <code>${escapeHtml(summary.createdItems.join(", "))}</code>`
        : "";
    const existingLine =
      summary.existingItems.length > 0
        ? `\n♻️ <b>Verified Existing:</b> <code>${escapeHtml(
            summary.existingItems.join(", ")
          )}</code>`
        : "";

    await updateStatus(
      `✅ <b>Vault Backbone Initialized</b>\n` +
        `📁 <b>Root:</b> <code>${escapeHtml(vaultName)}</code>\n` +
        `🆔 <b>VAULT_ROOT_ID:</b> <code>${escapeHtml(summary.rootId)}</code>${createdLine}${existingLine}\n` +
        `📂 <i>Category folders will be created automatically as you upload files.</i>\n` +
        `🔗 <a href="${escapeHtml(summary.rootLink)}">Open Vault in Google Drive</a>`
    );
    return;
  }

  const rootId = await getCachedVaultRoot(env, token, vaultName, explicitRootId);

  // --------------------------------------------------------------------------
  // FAST-PATH 0B: Instant Utility Commands (< 1.5s, 0 LLM turns)
  // --------------------------------------------------------------------------
  if (!fileObj && /^\/(clear|reset)(@\w+)?$/i.test(text)) {
    await clearOwnerHistory(env, token, rootId);
    await updateStatus("🧹 <b>Conversation memory cleared.</b>");
    return;
  }

  if (!fileObj && /^\/status(@\w+)?$/i.test(text)) {
    const [tree, history] = await Promise.all([
      getCachedVaultTree(env, token, rootId),
      loadOwnerHistory(env, token, rootId),
    ]);
    const fileCount = tree.filter(
      (f) => f.mimeType !== "application/vnd.google-apps.folder"
    ).length;
    const folderCount = tree.length - fileCount;
    await updateStatus(
      `📊 <b>Vault Status</b>\n` +
        `📁 <b>Root:</b> <code>${escapeHtml(vaultName)}</code> (${folderCount} folders, ${fileCount} files)\n` +
        `🆔 <b>Root ID:</b> <code>${escapeHtml(rootId)}</code>\n` +
        `🧠 <b>Memory:</b> ${env.CHAT_KV ? "Cloudflare KV" : "Drive Fallback"} (${history.length} cached messages)\n` +
        `⚡ <b>Elapsed:</b> ${Date.now() - startedAt}ms`
    );
    return;
  }

  if (!fileObj && isSaveSystemInstructionsCommand(text)) {
    await updateStatus("✍️ Saving <code>00_Core/_System_Instructions.md</code>...");
    const rulesBody = extractSystemInstructionsBody(text);
    const folderId = await ensureFolderPath(env, token, rootId, "00_Core");
    const saved = await upsertMarkdownFile(
      token,
      folderId,
      "_System_Instructions.md",
      rulesBody
    );
    await invalidateVaultCaches(env, { rulesContent: rulesBody });
    await updateStatus(
      `✅ <b>System Instructions Saved</b>\n` +
        `📁 <b>Path:</b> <code>00_Core/_System_Instructions.md</code>\n` +
        `🔗 <a href="${escapeHtml(saved.webViewLink)}">Open in Google Drive</a>`
    );
    return;
  }

  if (!fileObj && /^\/rules(@\w+)?$/i.test(text)) {
    const tree = await getCachedVaultTree(env, token, rootId);
    const rules = await getCachedSystemInstructions(env, token, tree);
    await sendLongReply(
      botToken,
      chatId,
      statusId,
      rules || "No _System_Instructions.md found yet. Send /init to bootstrap the vault."
    );
    return;
  }

  if (!fileObj && /^\/index(@\w+)?$/i.test(text)) {
    const tree = await getCachedVaultTree(env, token, rootId);
    const index = await readVaultIndex(token, tree);
    await sendLongReply(
      botToken,
      chatId,
      statusId,
      index || "_Vault_Index.md is currently empty. Send /init to create it."
    );
    return;
  }

  // --------------------------------------------------------------------------
  // BRANCH A: File Upload (+ Dynamic Category Creation + Single-Owner Memory)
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

    await updateStatus("🗂️ Determining category &amp; filing path...");
    const tree = await getCachedVaultTree(env, token, rootId);
    const [indexContent, sysInstructions] = await Promise.all([
      readVaultIndex(token, tree),
      getCachedSystemInstructions(env, token, tree),
    ]);

    const effectiveCaption = repliedText
      ? `${text}\n[Context from replied message: ${repliedText.slice(0, 400)}]`.trim()
      : text;

    const plan = await classifyAndPlanIngestion(
      env,
      fileObj.fileName,
      mimeType,
      extractedText,
      effectiveCaption,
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
    const targetFolderId = await ensureFolderPath(env, token, rootId, plan.folderPath);
    const uploaded = await uploadBinaryToDrive(
      token,
      targetFolderId,
      plan.cleanFilename,
      mimeType,
      buffer
    );

    if (plan.dbFilename && plan.dbHeader && plan.dbRow) {
      await updateStatus(`📊 Updating <code>00_Databases/${escapeHtml(plan.dbFilename)}</code>...`);
      const dbFolderId = await ensureFolderPath(env, token, rootId, "00_Databases");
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

    await invalidateVaultCaches(env);

    const prevHistory = await loadOwnerHistory(env, token, rootId);
    await saveOwnerHistory(env, token, rootId, [
      ...prevHistory,
      {
        role: "user",
        content: text
          ? `[Uploaded "${fileObj.fileName}" with note: "${text}"]`
          : `[Uploaded "${fileObj.fileName}"]`,
      },
      {
        role: "assistant",
        content: `Filed "${fileObj.fileName}" at ${plan.folderPath}/${plan.cleanFilename} (file_id: ${uploaded.id}). Summary: ${plan.summary}. Link: ${uploaded.webViewLink}`,
      },
    ]);

    const dbLine = plan.dbFilename
      ? `\n📊 <b>DB Updated:</b> <code>00_Databases/${escapeHtml(plan.dbFilename)}</code>`
      : "";

    await updateStatus(
      `✅ <b>Filed Successfully</b>\n` +
        `📁 <b>Path:</b> <code>${escapeHtml(vaultName)}/${escapeHtml(
          plan.folderPath
        )}/${escapeHtml(plan.cleanFilename)}</code>\n` +
        `📝 <b>Summary:</b> ${escapeHtml(plan.summary)}${dbLine}\n` +
        `🔗 <a href="${escapeHtml(uploaded.webViewLink)}">Open in Google Drive</a>`
    );
    return;
  }

  // --------------------------------------------------------------------------
  // BRANCH B: Natural Language Question / Task (With Rolling Memory)
  // --------------------------------------------------------------------------
  if (!text) {
    await updateStatus("Send /init to set up an empty vault, or send a question, voice note, or file.");
    return;
  }

  if (!voiceObj) {
    await updateStatus("🧠 Loading vault rules &amp; memory...");
  }

  const tree = await getCachedVaultTree(env, token, rootId);
  const [indexContent, sysInstructions, priorHistory] = await Promise.all([
    readVaultIndex(token, tree),
    getCachedSystemInstructions(env, token, tree),
    loadOwnerHistory(env, token, rootId),
  ]);

  const compactTree = tree.map((f) => ({
    id: f.id,
    path: f.path,
    type: f.mimeType === "application/vnd.google-apps.folder" ? "folder" : "file",
    link: f.webViewLink,
  }));

  const systemPrompt = `You are a private single-user vault assistant connected to the owner's Google Drive ("${vaultName}").
Current Date: ${new Date().toISOString().slice(0, 10)}

SYSTEM INSTRUCTIONS (_System_Instructions.md — STRICTLY FOLLOW THESE):
${sysInstructions || "(No _System_Instructions.md found yet.)"}

LIVE VAULT TREE:
${JSON.stringify(compactTree)}

MASTER INDEX (_Vault_Index.md):
${indexContent || "(Vault is currently empty)"}

OPERATIONAL RULES:
1. Follow SYSTEM INSTRUCTIONS above on taxonomy, dynamic category creation, naming, and tone.
2. Use the prior conversation turns below to resolve follow-up references ("it", "that file", "rename it", "move the previous one", etc.).
3. Answer directly and concisely using verified facts from the vault. Include Google Drive links when referencing specific files.
4. Call 'read_file' whenever you need exact details from a Markdown database, document, or PDF before answering.
5. Call 'write_markdown_file' to create or update Markdown databases, trackers, or notes.
6. Call 'move_or_rename_file' if asked to relocate, categorize, or rename existing files in the vault.
7. Never fabricate file contents, dates, or numbers. If a record is not in the vault, state that clearly.`;

  const userTurnContent = repliedText
    ? `[Replying to earlier message: "${repliedText.slice(0, 500)}"]\n\n${text}`
    : text;

  const messages = [
    { role: "system", content: systemPrompt },
    ...priorHistory,
    { role: "user", content: userTurnContent },
  ];

  const tools = getAgentTools();
  let finalReply = "";
  const completedActions = [];
  let mutatedVault = false;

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
      for (const tc of message.tool_calls) {
        const args = safeJsonParse(tc.function.arguments) || {};
        let toolOutput = "";

        if (tc.function.name === "list_vault_files") {
          await updateStatus(`🔍 Scanning vault tree (${escapeHtml(provider)})...`);
          const freshTree = await listVaultTree(token, rootId);
          toolOutput = JSON.stringify(
            freshTree.map((f) => ({ id: f.id, path: f.path, link: f.webViewLink }))
          );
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
          const folderId = await ensureFolderPath(env, token, rootId, args.folder_path);
          const saved = await upsertMarkdownFile(
            token,
            folderId,
            args.filename,
            args.content
          );
          mutatedVault = true;
          completedActions.push(`• Saved ${args.folder_path}/${args.filename}: ${saved.webViewLink}`);
          toolOutput = JSON.stringify({
            status: "saved",
            name: saved.name,
            link: saved.webViewLink,
          });
        } else if (tc.function.name === "move_or_rename_file") {
          await updateStatus(`📦 Moving/renaming file (${escapeHtml(provider)})...`);
          const moved = await moveOrRenameDriveFile(
            env,
            token,
            rootId,
            args.file_id,
            args.new_folder_path,
            args.new_name
          );
          mutatedVault = true;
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
      }
      continue;
    }

    finalReply = message.content || "Done.";
    break;
  }

  if (mutatedVault) {
    await invalidateVaultCaches(env);
  }

  if (!finalReply) {
    finalReply =
      completedActions.length > 0
        ? `✅ Completed:\n${completedActions.join("\n")}`
        : "⚠️ Reached maximum reasoning steps without a final answer.";
  }

  const assistantMemoryNote =
    completedActions.length > 0
      ? `${finalReply}\n[Actions: ${completedActions.join("; ")}]`
      : finalReply;

  await saveOwnerHistory(env, token, rootId, [
    ...priorHistory,
    { role: "user", content: userTurnContent },
    { role: "assistant", content: assistantMemoryNote },
  ]);

  const formattedReply = voiceObj
    ? `🎙️ "${text}"\n\n${finalReply}`
    : finalReply;

  await sendLongReply(botToken, chatId, statusId, formattedReply);
}

// ============================================================================
// IDEMPOTENT VAULT INITIALIZATION (/init)
// ============================================================================
async function initializeVaultStructure(env, token, vaultName, explicitRootId) {
  const rootId = await getCachedVaultRoot(env, token, vaultName, explicitRootId);

  const rootMetaRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${rootId}?fields=id,name,webViewLink`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const rootMeta = await rootMetaRes.json();
  const rootLink =
    rootMeta.webViewLink || `https://drive.google.com/drive/folders/${rootId}`;

  const createdItems = [];
  const existingItems = [];

  const existingTreeBefore = await listVaultTree(token, rootId);
  const existingPaths = new Set(existingTreeBefore.map((item) => item.path));

  for (const folderName of PREREQUISITE_FOLDERS) {
    await ensureFolderPath(env, token, rootId, folderName);
    if (existingPaths.has(folderName)) {
      existingItems.push(`${folderName}/`);
    } else {
      createdItems.push(`${folderName}/`);
    }
  }

  for (const seed of SEED_FILES) {
    const fullPath = seed.folderPath
      ? `${seed.folderPath}/${seed.filename}`
      : seed.filename;

    if (existingPaths.has(fullPath)) {
      existingItems.push(fullPath);
      continue;
    }

    const targetFolderId = seed.folderPath
      ? await ensureFolderPath(env, token, rootId, seed.folderPath)
      : rootId;

    await upsertMarkdownFile(token, targetFolderId, seed.filename, seed.content);
    createdItems.push(fullPath);
  }

  const freshTree = await listVaultTree(token, rootId);
  const activeRules = await readSystemInstructions(token, freshTree);
  if (env.CHAT_KV) {
    try {
      await env.CHAT_KV.put("vault_tree", JSON.stringify(freshTree), {
        expirationTtl: 120,
      });
      if (activeRules) {
        await env.CHAT_KV.put("sys_instructions", activeRules, {
          expirationTtl: 3600,
        });
      }
    } catch {
      // Non-fatal
    }
  }

  return { rootId, rootLink, createdItems, existingItems };
}

// ============================================================================
// SINGLE-OWNER KV + ISOLATE CACHING & MEMORY
// ============================================================================
async function getCachedGoogleAccessToken(env) {
  const now = Date.now();
  if (isolateTokenCache.token && isolateTokenCache.expiresAt > now + 60000) {
    return isolateTokenCache.token;
  }

  if (env.CHAT_KV) {
    try {
      const cached = await env.CHAT_KV.get("google_access_token");
      if (cached) {
        isolateTokenCache = { token: cached, expiresAt: now + 2400000 };
        return cached;
      }
    } catch {
      // Ignore KV read error and refresh directly
    }
  }

  const fresh = await getGoogleAccessToken(env);
  isolateTokenCache = { token: fresh, expiresAt: now + 3000000 };

  if (env.CHAT_KV) {
    try {
      await env.CHAT_KV.put("google_access_token", fresh, { expirationTtl: 3000 });
    } catch {
      // Non-fatal
    }
  }
  return fresh;
}

async function getCachedVaultRoot(env, token, vaultName, explicitRootId) {
  if (explicitRootId) {
    return explicitRootId;
  }

  const vaultKey = `vault_root_id:${vaultName}`;
  if (isolateRootCache.vaultKey === vaultKey && isolateRootCache.rootId) {
    return isolateRootCache.rootId;
  }

  if (env.CHAT_KV) {
    try {
      const cached = await env.CHAT_KV.get(vaultKey);
      if (cached) {
        isolateRootCache = { vaultKey, rootId: cached };
        return cached;
      }
    } catch {
      // Fallback to Drive lookup
    }
  }

  const rootId = await ensureVaultRoot(token, vaultName);
  isolateRootCache = { vaultKey, rootId };

  if (env.CHAT_KV) {
    try {
      await env.CHAT_KV.put(vaultKey, rootId);
    } catch {
      // Non-fatal
    }
  }
  return rootId;
}

async function getCachedVaultTree(env, token, rootId) {
  if (env.CHAT_KV) {
    try {
      const cached = await env.CHAT_KV.get("vault_tree");
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Refresh from Drive
    }
  }

  const tree = await listVaultTree(token, rootId);
  if (env.CHAT_KV) {
    try {
      await env.CHAT_KV.put("vault_tree", JSON.stringify(tree), { expirationTtl: 120 });
    } catch {
      // Non-fatal
    }
  }
  return tree;
}

async function getCachedSystemInstructions(env, token, tree) {
  if (env.CHAT_KV) {
    try {
      const cached = await env.CHAT_KV.get("sys_instructions");
      if (cached !== null) return cached;
    } catch {
      // Refresh from Drive
    }
  }

  const rules = await readSystemInstructions(token, tree);
  if (env.CHAT_KV && rules) {
    try {
      await env.CHAT_KV.put("sys_instructions", rules, { expirationTtl: 3600 });
    } catch {
      // Non-fatal
    }
  }
  return rules;
}

async function invalidateVaultCaches(env, { rulesContent } = {}) {
  if (!env.CHAT_KV) return;
  try {
    await env.CHAT_KV.delete("vault_tree");
    if (rulesContent !== undefined) {
      await env.CHAT_KV.put("sys_instructions", rulesContent, { expirationTtl: 3600 });
    } else {
      await env.CHAT_KV.delete("sys_instructions");
    }
  } catch {
    // Non-fatal
  }
}

async function loadOwnerHistory(env, token, rootId) {
  try {
    if (env.CHAT_KV) {
      const raw = await env.CHAT_KV.get("owner_history");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    }

    const q = encodeURIComponent(
      `name = '.chat_history.json' and '${rootId}' in parents and trashed = false`
    );
    const searchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const searchData = await searchRes.json();
    if (!searchData.files || searchData.files.length === 0) return [];

    const raw = await readDriveFileText(
      token,
      searchData.files[0].id,
      "application/json",
      null
    );
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveOwnerHistory(env, token, rootId, history) {
  const trimmed = history
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content)
    .slice(-8)
    .map((m) => ({
      role: m.role,
      content: String(m.content).slice(0, 900),
    }));

  try {
    if (env.CHAT_KV) {
      await env.CHAT_KV.put("owner_history", JSON.stringify(trimmed), {
        expirationTtl: 86400,
      });
      return;
    }

    await upsertMarkdownFile(
      token,
      rootId,
      ".chat_history.json",
      JSON.stringify(trimmed)
    );
  } catch (err) {
    console.error("MEMORY_SAVE_WARN:", err.message || err);
  }
}

async function clearOwnerHistory(env, token, rootId) {
  try {
    if (env.CHAT_KV) {
      await env.CHAT_KV.delete("owner_history");
    }
    const q = encodeURIComponent(
      `name = '.chat_history.json' and '${rootId}' in parents and trashed = false`
    );
    const searchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const searchData = await searchRes.json();
    if (searchData.files && searchData.files.length > 0) {
      await upsertMarkdownFile(token, rootId, ".chat_history.json", "[]");
    }
  } catch (err) {
    console.error("MEMORY_CLEAR_WARN:", err.message || err);
  }
}

// ============================================================================
// VOICE TRANSCRIPTION (GROQ WHISPER TURBO -> CLOUDFLARE WORKERS AI WHISPER)
// ============================================================================
async function transcribeVoiceBuffer(env, buffer, fileName, mimeType, startedAt) {
  const errors = [];
  const groqKey = clean(env.GROQ_API_KEY);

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

function isInitVaultCommand(text) {
  return (
    /^\/(init|initialize|initialise)(@\w+)?$/i.test(text) ||
    /^(init|initialize|initialise|setup|bootstrap)\s+(the\s+)?(vault|world|drive|structure)\.?$/i.test(
      text
    )
  );
}

function isSaveSystemInstructionsCommand(text) {
  return (
    /^\/seedrules(@\w+)?$/i.test(text) ||
    /^\/setrules(@\w+)?\s+/i.test(text) ||
    (/write_markdown_file/i.test(text) && /_System_Instructions\.md/i.test(text)) ||
    /^#\s*Vault System Instructions/i.test(text)
  );
}

function extractSystemInstructionsBody(text) {
  if (/^\/seedrules(@\w+)?$/i.test(text)) {
    return DEFAULT_SYSTEM_INSTRUCTIONS.trim();
  }
  if (/^\/setrules(@\w+)?\s+/i.test(text)) {
    return text.replace(/^\/setrules(@\w+)?\s+/i, "").trim();
  }
  const headingMatch = text.match(/^#\s*Vault System Instructions/im);
  if (headingMatch && headingMatch.index !== undefined) {
    return text.slice(headingMatch.index).trim();
  }
  const splitIdx = text.indexOf("\n\n");
  return (splitIdx !== -1 ? text.slice(splitIdx + 2) : text).trim();
}

// ============================================================================
// SINGLE-PASS DYNAMIC CATEGORY CLASSIFIER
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
  const existingFolders = tree
    .filter((t) => t.mimeType === "application/vnd.google-apps.folder")
    .map((t) => t.path);

  const prompt = `Classify this uploaded file and choose or create an intuitive, human- and agent-navigable category folder path in Google Drive.

SYSTEM INSTRUCTIONS (_System_Instructions.md — STRICTLY FOLLOW THESE RULES):
${(sysInstructions || DEFAULT_SYSTEM_INSTRUCTIONS).slice(0, 3000)}

ORIGINAL FILENAME: ${origName}
MIME TYPE: ${mimeType}
USER CAPTION / INSTRUCTIONS: ${userCaption || "(None — infer the clearest category & subcategory from the content)"}

EXISTING FOLDERS IN VAULT (REUSE THESE WHEN TOPICALLY EQUIVALENT):
${JSON.stringify(existingFolders)}

RECENT FILES IN VAULT:
${JSON.stringify(
  tree
    .filter((t) => t.mimeType !== "application/vnd.google-apps.folder")
    .map((t) => t.path)
    .slice(0, 35)
)}

CURRENT MASTER INDEX:
${(indexContent || "").slice(0, 1500)}

EXTRACTED FILE CONTENT (truncated to 4,500 chars):
${(extractedText || "(No selectable text)").slice(0, 4500)}

MANDATORY FOLDER & DB RULES:
1. NEVER place regular user documents, certificates, or references into \`00_Core\` or \`00_Databases\`. Those two folders are reserved for system instructions and Markdown databases.
2. Always assign a 2-level category path such as \`01_Certificates/<Domain>\` (e.g. \`01_Certificates/Blockchain\`, \`01_Certificates/AI_and_ML\`), \`02_Projects/<Project_Name>\`, \`03_Reference/<Topic>\`, or \`04_<Category>/<Subcategory>\`.
3. If an existing folder in EXISTING FOLDERS IN VAULT already covers this domain/topic, reuse its exact path rather than inventing a synonymous folder name.
4. \`dbFilename\` MUST be a bare Markdown filename inside \`00_Databases\` ONLY (e.g. \`Certificates_DB.md\`). NEVER include a \`00_Databases/\` prefix.

Return ONLY valid raw JSON (no markdown fences, no extra prose) with these exact keys:
{
  "folderPath": "2-level category/subcategory path inside the vault (e.g. 01_Certificates/Blockchain)",
  "cleanFilename": "YYYY-MM_Descriptive_Title.ext keeping the original extension",
  "summary": "1-sentence concrete summary of key facts, scores, dates, or entities",
  "dbFilename": "Bare Markdown filename inside 00_Databases ONLY (e.g. Certificates_DB.md)",
  "dbHeader": "Markdown table header + separator matching dbFilename",
  "dbRow": "Single Markdown table row matching dbHeader"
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
  const cleanDbFilename = (parsed.dbFilename || "")
    .replace(/^00_Databases\//i, "")
    .replace(/^\/+|\/+$/g, "");

  let folderPath = (parsed.folderPath || "03_Reference/General").replace(/^\/+|\/+$/g, "");
  if (/^00_(Core|Databases)$/i.test(folderPath)) {
    folderPath = "03_Reference/General";
  }

  return {
    folderPath,
    cleanFilename:
      ext && !safeCleanName.toLowerCase().endsWith(ext.toLowerCase())
        ? `${safeCleanName}${ext}`
        : safeCleanName,
    summary: parsed.summary || `Uploaded ${origName}`,
    dbFilename: cleanDbFilename,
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
        "HTTP-Referer": "https://telegram-drive-vault.workers.dev",
        "X-Title": "Telegram Drive Vault",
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
        description: "List all folders and files inside the vault on Google Drive.",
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
        description: "Create or update a Markdown database table or note inside the vault.",
        parameters: {
          type: "object",
          properties: {
            folder_path: {
              type: "string",
              description: "Relative folder path, e.g. 00_Core or 00_Databases",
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
        description: "Move an existing file to another folder path (creating new category subfolders if needed) and/or rename it in Google Drive.",
        parameters: {
          type: "object",
          properties: {
            file_id: { type: "string", description: "Google Drive file ID to move or rename." },
            new_folder_path: {
              type: "string",
              description: "Optional new relative folder path inside the vault, e.g. 01_Certificates/Blockchain",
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
// GOOGLE DRIVE REST API HELPERS (drive.file SCOPE + CREATE-THEN-RECONCILE)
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

async function trashDriveItem(token, fileId) {
  try {
    await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ trashed: true }),
    });
  } catch {
    // Non-fatal cleanup
  }
}

async function ensureVaultRoot(token, vaultName) {
  const escaped = vaultName.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const queryUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime%20asc&fields=files(id,name)`;

  const res = await fetch(queryUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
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
      name: vaultName,
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  const created = await createRes.json();

  await sleep(350);
  const verifyRes = await fetch(queryUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const verifyData = await verifyRes.json();
  if (verifyData.files && verifyData.files.length > 0) {
    const winnerId = verifyData.files[0].id;
    if (created.id && created.id !== winnerId) {
      await trashDriveItem(token, created.id);
    }
    return winnerId;
  }

  return created.id;
}

async function ensureFolderPath(env, token, rootId, pathStr) {
  const parts = pathStr.split("/").map((s) => s.trim()).filter(Boolean);
  let parentId = rootId;

  for (const part of parts) {
    const cacheKey = `folder_id:${parentId}:${part}`;

    if (isolateFolderCache.has(cacheKey)) {
      parentId = isolateFolderCache.get(cacheKey);
      continue;
    }

    if (env.CHAT_KV) {
      try {
        const kvFolderId = await env.CHAT_KV.get(cacheKey);
        if (kvFolderId) {
          isolateFolderCache.set(cacheKey, kvFolderId);
          parentId = kvFolderId;
          continue;
        }
      } catch {
        // Fallback to Drive lookup
      }
    }

    const escaped = part.replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `name = '${escaped}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
    );
    const queryUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime%20asc&fields=files(id)`;

    const res = await fetch(queryUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();

    let resolvedId;
    if (data.files && data.files.length > 0) {
      resolvedId = data.files[0].id;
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
      resolvedId = created.id;

      await sleep(300);
      const verifyRes = await fetch(queryUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const verifyData = await verifyRes.json();
      if (verifyData.files && verifyData.files.length > 0) {
        const winnerId = verifyData.files[0].id;
        if (resolvedId && resolvedId !== winnerId) {
          await trashDriveItem(token, resolvedId);
        }
        resolvedId = winnerId;
      }
    }

    isolateFolderCache.set(cacheKey, resolvedId);
    if (env.CHAT_KV && resolvedId) {
      try {
        await env.CHAT_KV.put(cacheKey, resolvedId, { expirationTtl: 86400 });
      } catch {
        // Non-fatal
      }
    }
    parentId = resolvedId;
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
    .filter((f) => f.id !== rootId && f.name !== ".chat_history.json")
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
    tree.find((f) => f.path === "00_Core/_System_Instructions.md") ||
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
  const boundary = "-------VaultUploadBoundary987654321";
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
  const queryUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime%20asc&fields=files(id)`;

  const searchRes = await fetch(queryUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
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
  const created = await uploadBinaryToDrive(
    token,
    folderId,
    filename,
    "text/markdown",
    encoder.encode(content).buffer
  );

  // Reconcile Drive search index lag so duplicate .md files are never retained
  await sleep(300);
  const verifyRes = await fetch(queryUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const verifyData = await verifyRes.json();
  if (verifyData.files && verifyData.files.length > 1) {
    const winnerId = verifyData.files[0].id;
    if (created.id && created.id !== winnerId) {
      await trashDriveItem(token, created.id);
      const patchRes = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${winnerId}?uploadType=media&fields=id,name,webViewLink`,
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
  }

  return created;
}

async function appendRowToMarkdownDB(token, folderId, filename, headerBlock, newRow) {
  const escaped = filename.replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `name = '${escaped}' and '${folderId}' in parents and trashed = false`
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime%20asc&fields=files(id)`,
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

async function moveOrRenameDriveFile(env, token, rootId, fileId, newFolderPath, newName) {
  const metaRes = await fetch(
    `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,parents`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const meta = await metaRes.json();
  if (!meta.id) return { error: "File not found" };

  const params = new URLSearchParams({ fields: "id,name,webViewLink" });
  if (newFolderPath) {
    const targetFolderId = await ensureFolderPath(env, token, rootId, newFolderPath);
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