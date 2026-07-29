const { app, BrowserWindow, Tray, Menu, nativeImage, screen, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

// ─── Configuration ───────────────────────────────────────────────────────────
const CONFIG = {
  screenshotIntervalMs: 20 * 1000,   // 20 seconds
  ollamaBaseUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen3-vl:4b-instruct',
  ollamaTextModel: 'qwen3-vl:4b-instruct',  // text-only model for aggregation
  maxRetries: 2,
  retryDelayMs: 3000,
  aggregationWindowMs: 10 * 60 * 1000,  // 10 minutes
  aggregationCheckIntervalMs: 60 * 1000, // check every 60s
  aggregationDelayMs: 30 * 1000,        // wait 30s after window ends before aggregating
};

// ─── Paths ───────────────────────────────────────────────────────────────────
const ROOT_DIR = app ? app.getPath('userData') : __dirname;
const SCREENSHOTS_DIR = path.join(ROOT_DIR, 'screenshots');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const AGGREGATIONS_DIR = path.join(ROOT_DIR, 'aggregations');

// ─── State ───────────────────────────────────────────────────────────────────
let mainWindow = null;
let tray = null;
let screenshotTimer = null;
let aggregationTimer = null;
let isRunning = true;
let isAggregating = false;
let aggregationQueue = new Set();  // Set of bucket keys being processed/queued
let pendingAggregations = [];      // sorted list of pending bucket starts

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Ensure a directory exists (recursive). */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Get YYYY-MM folder name for the current month. */
function getMonthFolder(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/** Get YYYY-MM-DD_HH filename for the given date (defaults to now). */
function getHourFilename(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  return `${y}-${m}-${d}_${h}.json`;
}

/** Get YYYY-MM-DD_HH-mm-ss timestamp string. */
function getTimestamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}_${h}-${min}-${s}`;
}

/**
 * Round a Date down to the nearest 10-minute boundary.
 * e.g. 17:03:25 → 17:00:00, 17:18:50 → 17:10:00
 */
function getTenMinuteBucketStart(date) {
  const d = new Date(date);
  d.setSeconds(0, 0);
  d.setMinutes(Math.floor(d.getMinutes() / 10) * 10);
  return d;
}

/** Get the bucket key string for a bucket start Date: "YYYY-MM-DD_HH-mm" */
function getBucketKey(bucketStart) {
  return getTimestamp(bucketStart).replace(/-\d{2}$/, ''); // remove seconds
}

/** Get aggregation file path for a bucket start */
function getAggregationPath(bucketStart) {
  const monthFolder = getMonthFolder(bucketStart);
  const bucketKey = getBucketKey(bucketStart);
  const dir = path.join(AGGREGATIONS_DIR, monthFolder);
  return { dir, filePath: path.join(dir, `${bucketKey}.json`), bucketKey };
}

/** Read a JSON file; returns parsed object or null. */
function readJsonFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) return null;
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error(`[LifeLens] Failed to read ${filePath}:`, e.message);
  }
  return null;
}

/** Read a JSON array file; returns array or empty array. */
function readJsonArrayFile(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) return [];
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error(`[LifeLens] Failed to read ${filePath}:`, e.message);
  }
  return [];
}

/** Append an entry to the current hour's JSON file (atomic-ish). */
function appendEntry(entry) {
  const monthFolder = getMonthFolder();
  const hourFile = getHourFilename();
  const dir = path.join(DATA_DIR, monthFolder);
  ensureDir(dir);

  const filePath = path.join(dir, hourFile);
  const entries = readJsonArrayFile(filePath);
  entries.push(entry);

  // Write to temp file first, then rename (atomic on most OS)
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(entries, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/** Save a PNG buffer to disk, return the relative path. */
function saveScreenshot(pngBuffer) {
  const monthFolder = getMonthFolder();
  const timestamp = getTimestamp();
  const dir = path.join(SCREENSHOTS_DIR, monthFolder);
  ensureDir(dir);

  const filename = `${timestamp}.png`;
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, pngBuffer);

  return path.join('screenshots', monthFolder, filename);
}

/** Read a file as base64 (for Ollama API). */
function fileToBase64(filePath) {
  const absPath = path.join(ROOT_DIR, filePath);
  const buf = fs.readFileSync(absPath);
  return buf.toString('base64');
}

/**
 * Read all entries whose timestamps fall within [windowStart, windowEnd).
 * Handles cross-hour boundaries by reading both hour files if needed.
 */
function readEntriesInWindow(windowStart, windowEnd) {
  const results = [];
  const start = new Date(windowStart);
  const end = new Date(windowEnd);

  // Collect unique hour keys needed
  const hours = new Set();
  let cursor = new Date(start);
  cursor.setMinutes(0, 0, 0);
  while (cursor <= end) {
    hours.add(getHourFilename(cursor));
    cursor = new Date(cursor.getTime() + 60 * 60 * 1000);
  }
  // Also include the end hour
  hours.add(getHourFilename(end));

  for (const hourFile of hours) {
    // Find the month folder for this specific hour file
    const [y, m, d, h] = hourFile.replace('.json', '').split(/[-_]/);
    const monthFolder = `${y}-${m}`;
    const filePath = path.join(DATA_DIR, monthFolder, hourFile);
    const entries = readJsonArrayFile(filePath);

    for (const entry of entries) {
      const ts = new Date(entry.timestamp).getTime();
      if (ts >= start.getTime() && ts < end.getTime()) {
        results.push(entry);
      }
    }
  }

  // Sort by timestamp
  results.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  return results;
}

/** Get the previous completed aggregation's project name, or null. */
function getPrevProjectName(bucketStart) {
  const prevStart = new Date(bucketStart.getTime() - CONFIG.aggregationWindowMs);
  const { filePath } = getAggregationPath(prevStart);
  const agg = readJsonFile(filePath);
  return agg?.project_name || null;
}

/** Send status update to renderer */
function sendAggregationStatus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lifelens:aggregation-status', {
      isAggregating,
      queueSize: aggregationQueue.size,
      pendingCount: pendingAggregations.length,
    });
  }
}

/** Save aggregation result to file */
function saveAggregation(bucketStart, data) {
  const { dir, filePath } = getAggregationPath(bucketStart);
  ensureDir(dir);

  const record = {
    window_start: bucketStart.toISOString(),
    window_end: new Date(bucketStart.getTime() + CONFIG.aggregationWindowMs).toISOString(),
    bucket_key: getBucketKey(bucketStart),
    ...data,
    aggregated_at: new Date().toISOString(),
  };

  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);

  return record;
}

// ─── Ollama API ──────────────────────────────────────────────────────────────

/**
 * Call Ollama chat API with an image.
 * Returns the model's text response, or null on failure.
 */
async function analyzeScreenshot(imagePath) {
  const base64Image = fileToBase64(imagePath);

  const promptText =
    'Look at this screenshot and describe what the user is currently doing in exactly 5 short, concise sentences. ' +
    'Each sentence should describe one specific activity or observation. ' +
    'Focus on what applications are open, what content is visible, and what task the user appears to be working on. ' +
    'Answer in the same language that appears on screen. ' +
    'Do NOT number the sentences — just output 5 plain sentences separated by newlines.';

  // Ollama native vision format: "images" field at message level
  const body = JSON.stringify({
    model: CONFIG.ollamaModel,
    stream: false,
    messages: [
      {
        role: 'user',
        content: promptText,
        images: [base64Image],
      },
    ],
    options: {
      num_predict: 256,
      temperature: 0.3,
    },
  });

  for (let attempt = 0; attempt <= CONFIG.maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60000);

      const res = await fetch(`${CONFIG.ollamaBaseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`HTTP ${res.status}: ${errText}`);
      }

      const json = await res.json();
      const text = json?.message?.content || '';
      return text.trim();
    } catch (e) {
      console.error(
        `[LifeLens] Ollama attempt ${attempt + 1}/${CONFIG.maxRetries + 1} failed:`,
        e.message
      );
      if (attempt < CONFIG.maxRetries) {
        await sleep(CONFIG.retryDelayMs);
      }
    }
  }
  return null;
}

/**
 * Call Ollama with a text-only prompt (no image).
 * Returns the model's text response, or null on failure.
 */
async function ollamaTextChat(promptText, options = {}) {
  const body = JSON.stringify({
    model: CONFIG.ollamaTextModel,
    stream: false,
    messages: [
      {
        role: 'user',
        content: promptText,
      },
    ],
    options: {
      num_predict: options.num_predict || 1024,
      temperature: options.temperature || 0.4,
    },
  });

  for (let attempt = 0; attempt <= CONFIG.maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120000);

      const res = await fetch(`${CONFIG.ollamaBaseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`HTTP ${res.status}: ${errText}`);
      }

      const json = await res.json();
      const text = json?.message?.content || '';
      return text.trim();
    } catch (e) {
      console.error(
        `[LifeLens] Ollama text chat attempt ${attempt + 1}/${CONFIG.maxRetries + 1} failed:`,
        e.message
      );
      if (attempt < CONFIG.maxRetries) {
        await sleep(CONFIG.retryDelayMs);
      }
    }
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Aggregation Engine ──────────────────────────────────────────────────────

/**
 * Aggregate a single 10-minute window.
 * Reads entries, sends to Ollama for structured summarization,
 * saves the result, and notifies the renderer.
 */
async function aggregateWindow(bucketStart) {
  const bucketKey = getBucketKey(bucketStart);
  const windowEnd = new Date(bucketStart.getTime() + CONFIG.aggregationWindowMs);

  console.log(`[LifeLens] 🔄 Aggregating window: ${bucketKey}`);

  // Read all entries in this window
  const entries = readEntriesInWindow(bucketStart, windowEnd);

  if (entries.length === 0) {
    console.log(`[LifeLens] ⚠️ No entries in window ${bucketKey}, skipping aggregation.`);
    // Save an empty placeholder so we don't keep retrying
    saveAggregation(bucketStart, {
      project_name: '(无活动)',
      category: '工作',
      description: '该时间段内无活动记录。',
      software: [],
      todos: [],
      entry_count: 0,
    });
    aggregationQueue.delete(bucketKey);
    sendAggregationStatus();
    return null;
  }

  // Build activity text for the prompt
  const activityLines = entries.map((entry, i) => {
    const time = new Date(entry.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    const acts = (entry.activity || ['(无)']).filter(s => s && s.trim()).join('；');
    return `[${time}] ${acts}`;
  });

  const prevProjectName = getPrevProjectName(bucketStart);
  const prevContext = prevProjectName
    ? `\n上一个10分钟时段的项目名称是："${prevProjectName}"。如果当前活动与上一个时段相似，请使用完全相同的项目名称。`
    : '';

  const promptText = `你是一个活动分析助手。请根据以下10分钟内的用户活动记录，生成结构化的JSON摘要。${prevContext}

活动记录（每20秒一条）：
${activityLines.join('\n')}

请只输出合法的JSON（不要markdown代码块标记），格式如下：
{
  "project_name": "用户正在做的项目名称，需包含具体名称，如：玩《荒野大镖客》、看《甄嬛传》、开发LifeLens、写《2026年中报告》",
  "category": "娱乐|工作|学习|社交",
  "description": "详细描述，约800-1000字中文。描述用户在这10分钟内具体做了什么，有哪些操作，使用了什么工具，完成了什么任务等。要具体、生动、有用。",
  "software": ["软件1", "软件2", "软件3"],
  "todos": ["可能遗漏的待办事项1", "待办事项2"]
}

重要规则：
- project_name 必须包含具体的项目/游戏/影视/文档名称。如果与上一个时段活动相同，请使用完全相同的项目名称"${prevProjectName || ''}"
- category 只能是以下四个值之一：娱乐、工作、学习、社交
- description 要详细，约800-1000字，描述具体活动内容
- software 列出所有出现过的软件或工具
- todos 列出可能遗漏的重要待办事项，如果没有则为空数组 []
- 只输出JSON，不要有任何其他文字`;

  const response = await ollamaTextChat(promptText, { num_predict: 2048, temperature: 0.3 });

  if (!response) {
    console.error(`[LifeLens] ❌ Aggregation failed for ${bucketKey}: no response from Ollama`);
    // Don't save failed aggregation — will retry later
    aggregationQueue.delete(bucketKey);
    sendAggregationStatus();
    return null;
  }

  // Parse the JSON response
  let parsed;
  try {
    // Try to extract JSON from the response (handle markdown code fences etc.)
    let jsonStr = response.trim();
    // Remove markdown code fences if present
    jsonStr = jsonStr.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/, '');

    // Find the outermost { }
    const firstBrace = jsonStr.indexOf('{');
    const lastBrace = jsonStr.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
    }

    parsed = JSON.parse(jsonStr);
  } catch (e) {
    console.error(`[LifeLens] ❌ Failed to parse aggregation JSON for ${bucketKey}:`, e.message);
    console.error(`[LifeLens] Raw response:`, response.substring(0, 500));
    // Save a fallback entry
    parsed = {
      project_name: '(解析失败)',
      category: '工作',
      description: `聚合分析失败，原始响应：${response.substring(0, 500)}`,
      software: [],
      todos: [],
    };
  }

  // Validate and normalize
  const validCategories = ['娱乐', '工作', '学习', '社交'];
  const normalized = {
    project_name: String(parsed.project_name || '(未知项目)').trim(),
    category: validCategories.includes(parsed.category) ? parsed.category : '工作',
    description: String(parsed.description || '无描述').trim(),
    software: Array.isArray(parsed.software) ? parsed.software.map(String) : [],
    todos: Array.isArray(parsed.todos) ? parsed.todos.map(String) : [],
    entry_count: entries.length,
  };

  // Save
  const record = saveAggregation(bucketStart, normalized);
  console.log(`[LifeLens] ✅ Aggregated ${bucketKey}: ${normalized.project_name} [${normalized.category}] (${entries.length} entries)`);

  // Notify renderer
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('lifelens:new-aggregation', record);
  }

  // Remove from queue
  aggregationQueue.delete(bucketKey);
  sendAggregationStatus();

  return record;
}

/**
 * Find all unprocessed 10-minute windows by scanning data directories.
 * Returns sorted array of bucket start Dates.
 */
function findPendingWindows() {
  const processed = new Set();
  const pending = [];

  // Collect all processed bucket keys from aggregations dir
  if (fs.existsSync(AGGREGATIONS_DIR)) {
    const monthDirs = fs.readdirSync(AGGREGATIONS_DIR);
    for (const monthDir of monthDirs) {
      const monthPath = path.join(AGGREGATIONS_DIR, monthDir);
      if (!fs.statSync(monthPath).isDirectory()) continue;
      const files = fs.readdirSync(monthPath);
      for (const file of files) {
        if (file.endsWith('.json')) {
          processed.add(file.replace('.json', ''));
        }
      }
    }
  }

  // Scan data directories for entries
  if (!fs.existsSync(DATA_DIR)) return [];

  const monthDirs = fs.readdirSync(DATA_DIR);
  for (const monthDir of monthDirs) {
    const monthPath = path.join(DATA_DIR, monthDir);
    if (!fs.statSync(monthPath).isDirectory()) continue;

    const hourFiles = fs.readdirSync(monthPath).filter(f => f.endsWith('.json') && !f.endsWith('.tmp'));
    const bucketsInMonth = new Set();

    for (const hourFile of hourFiles) {
      const filePath = path.join(monthPath, hourFile);
      const entries = readJsonArrayFile(filePath);

      for (const entry of entries) {
        if (!entry.timestamp) continue;
        const ts = new Date(entry.timestamp);
        const bucketStart = getTenMinuteBucketStart(ts);
        const bucketKey = getBucketKey(bucketStart);

        if (!processed.has(bucketKey) && !bucketsInMonth.has(bucketKey)) {
          // Only include windows that are complete (ended at least 30s ago)
          const windowEnd = new Date(bucketStart.getTime() + CONFIG.aggregationWindowMs);
          if (Date.now() - windowEnd.getTime() > CONFIG.aggregationDelayMs) {
            bucketsInMonth.add(bucketKey);
            pending.push(bucketStart);
          }
        }
      }
    }
  }

  // Sort by time (oldest first)
  pending.sort((a, b) => a.getTime() - b.getTime());
  return pending;
}

/**
 * Process the next pending aggregation in the queue.
 * Returns true if there's more to process, false if queue is empty.
 */
async function processNextPending() {
  if (!isRunning || pendingAggregations.length === 0) {
    isAggregating = false;
    sendAggregationStatus();
    return false;
  }

  isAggregating = true;
  sendAggregationStatus();

  const bucketStart = pendingAggregations.shift();
  const bucketKey = getBucketKey(bucketStart);

  // Check if already processed (might have been processed since we scanned)
  const { filePath } = getAggregationPath(bucketStart);
  if (fs.existsSync(filePath)) {
    console.log(`[LifeLens] ⏭️ Already aggregated: ${bucketKey}`);
    return pendingAggregations.length > 0;
  }

  aggregationQueue.add(bucketKey);
  sendAggregationStatus();

  await aggregateWindow(bucketStart);

  return pendingAggregations.length > 0;
}

/** Process all pending aggregations sequentially */
async function processPendingAggregations() {
  console.log(`[LifeLens] 📋 Scanning for pending aggregation windows...`);
  pendingAggregations = findPendingWindows();
  console.log(`[LifeLens] 📋 Found ${pendingAggregations.length} pending windows`);

  if (pendingAggregations.length > 0) {
    sendAggregationStatus();
  }

  // Process up to 3 at a time to not overwhelm Ollama
  const batchSize = 3;
  while (pendingAggregations.length > 0 && isRunning) {
    const promises = [];
    const toProcess = pendingAggregations.splice(0, batchSize);

    for (const bucketStart of toProcess) {
      const bucketKey = getBucketKey(bucketStart);
      const { filePath } = getAggregationPath(bucketStart);

      if (fs.existsSync(filePath)) {
        console.log(`[LifeLens] ⏭️ Already aggregated: ${bucketKey}`);
        continue;
      }

      aggregationQueue.add(bucketKey);
      promises.push(aggregateWindow(bucketStart));
    }

    if (promises.length > 0) {
      sendAggregationStatus();
      await Promise.allSettled(promises);
    }
  }

  isAggregating = false;
  sendAggregationStatus();
  console.log(`[LifeLens] ✅ Pending aggregation processing complete.`);
}

/** Check for newly completed windows that need aggregation */
async function checkForNewWindows() {
  if (!isRunning || isAggregating) return;

  const pending = findPendingWindows();

  if (pending.length > 0) {
    // Process up to 12 windows per cycle (2 hours worth) to catch up
    const batch = pending.slice(0, 12);
    console.log(`[LifeLens] 📋 Found ${pending.length} pending, processing ${batch.length} windows`);
    pendingAggregations = batch;
    isAggregating = true;
    sendAggregationStatus();

    for (const bucketStart of batch) {
      if (!isRunning) break;
      const bucketKey = getBucketKey(bucketStart);
      const { filePath } = getAggregationPath(bucketStart);
      if (fs.existsSync(filePath)) continue;

      aggregationQueue.add(bucketKey);
      await aggregateWindow(bucketStart);
    }

    isAggregating = false;
    sendAggregationStatus();
  }
}

// ─── Core Loop ───────────────────────────────────────────────────────────────

async function captureAndAnalyze() {
  if (!isRunning) return;

  const timestamp = getTimestamp();
  const isoTime = new Date().toISOString();
  console.log(`[LifeLens] 📸 ${timestamp} — Capturing screenshot...`);

  try {
    // 1. Take screenshot
    const screenshot = await require('screenshot-desktop')();
    const imgPath = saveScreenshot(screenshot);
    console.log(`[LifeLens] 💾 Saved: ${imgPath}`);

    // 2. Analyze with Ollama
    console.log(`[LifeLens] 🤖 Analyzing with ${CONFIG.ollamaModel}...`);
    const summary = await analyzeScreenshot(imgPath);

    // 3. Build entry
    const entry = {
      timestamp: isoTime,
      image_path: imgPath,
      activity: summary
        ? summary.split('\n').filter((s) => s.trim())
        : ['(Analysis unavailable)'],
    };

    // 4. Append to hourly JSON
    appendEntry(entry);
    console.log(`[LifeLens] ✅ Activity: ${entry.activity[0] || '(empty)'}`);

    // Notify renderer
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('lifelens:new-entry', entry);
    }
  } catch (e) {
    console.error(`[LifeLens] ❌ Capture error:`, e.message);
  }
}

// ─── IPC Handlers ────────────────────────────────────────────────────────────

// ─── QA Agentic Search ───────────────────────────────────────────────────────

/**
 * Search aggregations and/or entries for matching keywords.
 * Returns scored, sorted, limited results.
 */
function searchInData({ keywords, timeRange = '3days', searchIn = 'both', maxResults = 10 }) {
  const results = [];
  const now = new Date();

  // Determine time cutoff
  let cutoff = null;
  switch (timeRange) {
    case 'today':
      cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      break;
    case 'yesterday':
      cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      break;
    case '3days':
      cutoff = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
      break;
    case '7days':
      cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      break;
    default:
      cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000); // fallback to 7 days
  }

  const kwLower = (keywords || []).map(k => k.toLowerCase()).filter(k => k.length > 0);

  // ── Search aggregations ──────────────────────────────────────────────────
  if ((searchIn === 'aggregations' || searchIn === 'both') && fs.existsSync(AGGREGATIONS_DIR)) {
    const monthDirs = fs.readdirSync(AGGREGATIONS_DIR);
    for (const monthDir of monthDirs) {
      const monthPath = path.join(AGGREGATIONS_DIR, monthDir);
      if (!fs.statSync(monthPath).isDirectory()) continue;

      const files = fs.readdirSync(monthPath).filter(f => f.endsWith('.json') && !f.endsWith('.tmp'));
      for (const file of files) {
        if (results.length >= maxResults * 2) break; // early exit

        const agg = readJsonFile(path.join(monthPath, file));
        if (!agg || !agg.window_start) continue;

        // Time filter
        if (cutoff && new Date(agg.window_start) < cutoff) continue;

        // Score: count keyword matches in relevant fields
        const searchText = [
          agg.project_name || '',
          agg.description || '',
          (agg.software || []).join(' '),
          (agg.todos || []).join(' '),
        ].join(' ').toLowerCase();

        let score = 0;
        for (const kw of kwLower) {
          const re = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
          const matches = (searchText.match(re) || []).length;
          score += matches;
        }

        if (score > 0) {
          results.push({
            type: 'aggregation',
            source: agg.bucket_key,
            time: agg.window_start,
            project_name: agg.project_name,
            category: agg.category,
            snippet: (agg.description || '').substring(0, 300),
            software: agg.software || [],
            score,
          });
        }
      }
    }
  }

  // ── Search entries (20s summaries) ───────────────────────────────────────
  if ((searchIn === 'entries' || searchIn === 'both') && fs.existsSync(DATA_DIR)) {
    const monthDirs = fs.readdirSync(DATA_DIR);
    for (const monthDir of monthDirs) {
      const monthPath = path.join(DATA_DIR, monthDir);
      if (!fs.statSync(monthPath).isDirectory()) continue;

      const hourFiles = fs.readdirSync(monthPath).filter(f => f.endsWith('.json') && !f.endsWith('.tmp'));
      for (const hourFile of hourFiles) {
        if (results.length >= maxResults * 2) break;

        const entries = readJsonArrayFile(path.join(monthPath, hourFile));
        for (const entry of entries) {
          if (results.length >= maxResults * 2) break;
          if (!entry.timestamp) continue;

          // Time filter
          if (cutoff && new Date(entry.timestamp) < cutoff) continue;

          const searchText = (entry.activity || []).join(' ').toLowerCase();
          if (!searchText.trim()) continue;

          let score = 0;
          for (const kw of kwLower) {
            const re = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
            const matches = (searchText.match(re) || []).length;
            score += matches;
          }

          if (score > 0) {
            results.push({
              type: 'entry',
              source: entry.timestamp,
              time: entry.timestamp,
              snippet: (entry.activity || []).join(' | ').substring(0, 300),
              score,
            });
          }
        }
      }
    }
  }

  // Sort by score descending, then by time descending
  results.sort((a, b) => b.score - a.score || new Date(b.time) - new Date(a.time));

  // Deduplicate similar entries (keep highest scored)
  const seen = new Set();
  const deduped = [];
  for (const r of results) {
    const key = r.snippet.substring(0, 60);
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(r);
      if (deduped.length >= maxResults) break;
    }
  }

  return deduped;
}

/** Format search results into a string for the LLM context. */
function formatSearchResults(results) {
  if (results.length === 0) return '(未找到匹配的记录)';

  return results.map((r, i) => {
    const time = new Date(r.time).toLocaleString('zh-CN', { hour12: false });
    if (r.type === 'aggregation') {
      return `[${i + 1}] 📊汇总 | ${time} | ${r.project_name || '?'} [${r.category}] | ${r.snippet}`;
    } else {
      return `[${i + 1}] 📸记录 | ${time} | ${r.snippet}`;
    }
  }).join('\n');
}

/**
 * Agentic QA loop:
 * 1. Ask model to decide: search for more info, or answer the question.
 * 2. If search → execute → feed results back → repeat (up to 3 iterations).
 * 3. If answer → return final answer.
 */
async function qaAgenticLoop(question) {
  const searchSteps = [];
  let context = '';
  const MAX_ITERATIONS = 3;

  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    const searchHistory = searchSteps.length > 0
      ? `\n已执行的搜索:\n${searchSteps.map((s, i) => `第${i + 1}次: 关键词=[${s.keywords.join(', ')}] 范围=${s.timeRange} 类型=${s.searchIn} → 找到${s.resultCount}条`).join('\n')}`
      : '';

    const prompt = `你是一个智能助手，可以搜索用户的活动记录来回答问题。用户的所有活动每20秒被截图并分析，每10分钟生成结构化汇总。

用户问题：${question}

当前已搜索到的上下文：
${context || '(尚无上下文，需要搜索)'}
${searchHistory}

请决定下一步操作。如果需要更多信息才能回答问题，输出JSON格式的搜索计划（不要markdown标记）：
{"action":"search","keywords":["关键词1","关键词2"],"time_range":"today|yesterday|3days|7days","search_in":"aggregations|entries|both"}

如果已掌握足够信息，直接输出答案（纯文本，不要JSON）。

重要：
- time_range 控制在必要的最小范围，如非必须不要超过3天
- search_in 根据问题类型选择：查项目/分类用aggregations，查具体操作细节用entries
- 如果问题与活动记录无关（通用知识问题），直接回答即可，不需要搜索
- 如果是搜索，keywords最好是具体的中文词，避免太宽泛的词

你选择：SEARCH 还是 ANSWER？`;

    console.log(`[LifeLens] 🤖 QA iteration ${iter + 1}/${MAX_ITERATIONS}`);
    const response = await ollamaTextChat(prompt, { num_predict: 1024, temperature: 0.2 });

    if (!response) {
      return {
        answer: '抱歉，模型暂时无法响应。请确认 Ollama 正在运行。',
        searchSteps,
        error: true,
      };
    }

    const trimmed = response.trim();

    // Try to parse as JSON search plan
    let searchPlan = null;
    try {
      // Extract JSON if present
      let jsonStr = trimmed;
      const firstBrace = jsonStr.indexOf('{');
      const lastBrace = jsonStr.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
        jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
      }
      const parsed = JSON.parse(jsonStr);
      if (parsed.action === 'search' && Array.isArray(parsed.keywords)) {
        searchPlan = parsed;
      }
    } catch (e) {
      // Not JSON → treat as final answer
    }

    if (searchPlan) {
      // Execute search
      const keywords = (searchPlan.keywords || []).slice(0, 5); // max 5 keywords
      const timeRange = searchPlan.time_range || '3days';
      const searchIn = searchPlan.search_in || 'both';

      console.log(`[LifeLens] 🔍 Searching: keywords=[${keywords.join(', ')}] range=${timeRange} in=${searchIn}`);

      const results = searchInData({ keywords, timeRange, searchIn, maxResults: 8 });

      searchSteps.push({
        keywords,
        timeRange,
        searchIn,
        resultCount: results.length,
      });

      if (results.length > 0) {
        context += `\n\n--- 搜索第${iter + 1}次结果 ---\n${formatSearchResults(results)}\n`;
      } else {
        context += `\n\n--- 搜索第${iter + 1}次：关键词 [${keywords.join(', ')}] 未找到结果 ---\n`;
      }

      console.log(`[LifeLens] 📋 Search returned ${results.length} results`);
      // Continue to next iteration
    } else {
      // Final answer
      console.log(`[LifeLens] ✅ QA complete after ${iter + 1} iteration(s)`);
      return {
        answer: trimmed,
        searchSteps,
        contextUsed: !!context,
      };
    }
  }

  // Max iterations reached — force final answer
  console.log(`[LifeLens] ⚠️ Max iterations reached, forcing final answer`);
  const finalPrompt = `你是一个智能助手。基于以下搜索到的用户活动上下文，回答用户的问题。

用户问题：${question}

搜索到的相关活动记录：
${context || '(未找到相关记录)'}

请根据上述记录回答用户的问题。如果记录中没有相关信息，如实说明。请用中文回答。`;

  const finalAnswer = await ollamaTextChat(finalPrompt, { num_predict: 1536, temperature: 0.4 });

  return {
    answer: finalAnswer || '抱歉，无法生成回答。',
    searchSteps,
    contextUsed: !!context,
    forcedAnswer: true,
  };
}

function setupIpcHandlers() {
  // Get aggregations list with optional filters
  ipcMain.handle('lifelens:get-aggregations', async (_event, filters = {}) => {
    const results = [];
    if (!fs.existsSync(AGGREGATIONS_DIR)) return results;

    const { project, software, startTime, endTime, limit = 100, offset = 0 } = filters;

    const monthDirs = fs.readdirSync(AGGREGATIONS_DIR).sort().reverse();

    for (const monthDir of monthDirs) {
      const monthPath = path.join(AGGREGATIONS_DIR, monthDir);
      if (!fs.statSync(monthPath).isDirectory()) continue;

      const files = fs.readdirSync(monthPath)
        .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
        .sort()
        .reverse();

      for (const file of files) {
        const agg = readJsonFile(path.join(monthPath, file));
        if (!agg) continue;

        // Apply filters
        if (startTime && new Date(agg.window_start) < new Date(startTime)) continue;
        if (endTime && new Date(agg.window_end) > new Date(endTime)) continue;
        if (project && !agg.project_name?.toLowerCase().includes(project.toLowerCase())) continue;
        if (software) {
          const swLower = software.toLowerCase();
          const hasSoftware = (agg.software || []).some(s => s.toLowerCase().includes(swLower));
          if (!hasSoftware) continue;
        }

        results.push(agg);
      }
    }

    return results.slice(offset, offset + limit);
  });

  // Get aggregation status
  ipcMain.handle('lifelens:get-aggregation-status', async () => {
    return {
      isAggregating,
      queueSize: aggregationQueue.size,
      pendingCount: pendingAggregations.length,
      queueKeys: Array.from(aggregationQueue),
    };
  });

  // Get heatmap data (aggregations for a date range)
  ipcMain.handle('lifelens:get-heatmap-data', async (_event, { days = 7 } = {}) => {
    const results = [];
    if (!fs.existsSync(AGGREGATIONS_DIR)) return results;

    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const monthDirs = fs.readdirSync(AGGREGATIONS_DIR);
    for (const monthDir of monthDirs) {
      const monthPath = path.join(AGGREGATIONS_DIR, monthDir);
      if (!fs.statSync(monthPath).isDirectory()) continue;

      const files = fs.readdirSync(monthPath)
        .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'));

      for (const file of files) {
        const agg = readJsonFile(path.join(monthPath, file));
        if (!agg || !agg.window_start) continue;
        if (new Date(agg.window_start) < cutoff) continue;

        results.push({
          bucket_key: agg.bucket_key,
          window_start: agg.window_start,
          window_end: agg.window_end,
          project_name: agg.project_name,
          category: agg.category,
          software: agg.software,
          entry_count: agg.entry_count,
        });
      }
    }

    results.sort((a, b) => new Date(b.window_start) - new Date(a.window_start));
    return results;
  });

  // Get a single aggregation detail
  ipcMain.handle('lifelens:get-aggregation-detail', async (_event, bucketKey) => {
    // bucketKey format: "YYYY-MM-DD_HH-mm"
    const parts = bucketKey.split('_');
    if (parts.length !== 2) return null;

    const [date, time] = parts;
    const [y, m, d] = date.split('-');
    const monthFolder = `${y}-${m}`;
    const filePath = path.join(AGGREGATIONS_DIR, monthFolder, `${bucketKey}.json`);

    return readJsonFile(filePath);
  });

  // QA agentic search
  ipcMain.handle('lifelens:qa-ask', async (_event, question) => {
    if (!question || !question.trim()) {
      return { answer: '请提供一个问题。', searchSteps: [] };
    }
    console.log(`[LifeLens] ❓ QA question: ${question.substring(0, 100)}`);
    const result = await qaAgenticLoop(question.trim());
    return result;
  });
}

// ─── System Tray ─────────────────────────────────────────────────────────────

function createTray() {
  const icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('LifeLens — Activity Logger');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Window',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: 'Pause / Resume',
      click: () => {
        isRunning = !isRunning;
        const label = isRunning ? 'Resumed' : 'Paused';
        console.log(`[LifeLens] ⏯️ ${label}`);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('lifelens:status', { isRunning });
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit LifeLens',
      click: () => {
        isRunning = false;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);

  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ─── Main Window ─────────────────────────────────────────────────────────────

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 560,
    height: 780,
    title: 'LifeLens — Activity Logger',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
  });

  mainWindow.loadFile('index.html');

  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('page-title-updated', (e) => e.preventDefault());
}

// ─── App Lifecycle ───────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  console.log('[LifeLens] 🚀 Starting LifeLens...');
  console.log(`[LifeLens] 📂 Data:         ${DATA_DIR}`);
  console.log(`[LifeLens] 📊 Aggregations: ${AGGREGATIONS_DIR}`);
  console.log(`[LifeLens] 🖼️  Images:       ${SCREENSHOTS_DIR}`);
  console.log(`[LifeLens] 🤖 Model:        ${CONFIG.ollamaModel}`);
  console.log(`[LifeLens] ⏱️  Interval:      ${CONFIG.screenshotIntervalMs / 1000}s`);
  console.log(`[LifeLens] 📦 Agg window:   ${CONFIG.aggregationWindowMs / 60000}min`);

  setupIpcHandlers();
  createWindow();
  createTray();

  mainWindow.show();
  mainWindow.focus();

  // Start capture loop
  await captureAndAnalyze();
  screenshotTimer = setInterval(captureAndAnalyze, CONFIG.screenshotIntervalMs);

  // Process any pending aggregations on startup (with a small delay to let things settle)
  setTimeout(() => {
    processPendingAggregations();
  }, 3000);

  // Periodic check for new windows to aggregate
  aggregationTimer = setInterval(() => {
    checkForNewWindows();
  }, CONFIG.aggregationCheckIntervalMs);

  // Check for idle detection every 5 minutes
  setInterval(() => {
    if (!isRunning) return;
    const idleSeconds = require('electron').powerMonitor.getSystemIdleTime();
    if (idleSeconds > 300) {
      console.log(`[LifeLens] 😴 System idle for ${Math.round(idleSeconds)}s — skipping captures`);
    }
  }, 5 * 60 * 1000);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  app.isQuitting = true;
  isRunning = false;
  if (screenshotTimer) {
    clearInterval(screenshotTimer);
    screenshotTimer = null;
  }
  if (aggregationTimer) {
    clearInterval(aggregationTimer);
    aggregationTimer = null;
  }
  console.log('[LifeLens] 👋 LifeLens stopped.');
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
  } else {
    createWindow();
  }
});
