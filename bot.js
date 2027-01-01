require('dotenv').config();

const fs = require('fs');
const path = require('path');
const express = require('express');
const mineflayer = require('mineflayer');
const { Client, GatewayIntentBits, EmbedBuilder, Events } = require('discord.js');

// --- Configuration ---
const PORT = Number(process.env.PORT) || 3000;
const DISCORD_TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const DISCORD_CHANNEL_ID = (process.env.DISCORD_CHANNEL_ID || '').trim();
const ALLOWED_USER_IDS = new Set(
  (process.env.ALLOWED_USER_ID || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);
const STATUS_MESSAGE_ID_ENV = (process.env.STATUS_MESSAGE_ID || '').trim();

const MC_HOST = (process.env.MC_HOST || '').trim();
const MC_PORT = Number(process.env.MC_PORT) || 25565;
const MC_USERNAME = (process.env.MC_USERNAME || '').trim();
const MC_VERSION = (process.env.MC_VERSION || '').trim() || undefined;
const MC_AUTH = (process.env.MC_AUTH || 'offline').trim();
const MC_PASSWORD = (process.env.MC_PASSWORD || '').trim();
const MC_LOGIN_DELAY_MS = Math.max(500, Number(process.env.MC_LOGIN_DELAY_MS) || 2500);

const HIDE_SELF_FROM_LIST =
  String(process.env.HIDE_SELF_FROM_LIST || 'false').toLowerCase() === 'true';
const RECONNECT_DELAY_MS = Math.max(5000, Number(process.env.RECONNECT_DELAY_MS) || 20000);

const STATE_FILE = path.join(__dirname, 'state.json');

// Items that hide a player from the Minecraft Locator Bar (priority order)
const STEALTH_HEAD_PRIORITY = [
  'player_head',
  'zombie_head',
  'skeleton_skull',
  'creeper_head',
  'wither_skeleton_skull',
  'piglin_head',
  'dragon_head',
  'carved_pumpkin',
];
const STEALTH_HEAD_SET = new Set(STEALTH_HEAD_PRIORITY);

// Login chat patterns (stripped of § color codes)
const LOGIN_PROMPT_RE =
  /(?:please\s+(?:log\s*in|login|authenticate)|\/login\s*[<\[("']?\s*password|\/l\s*[<\[("']?\s*password|not logged in)/i;
const LOGIN_SUCCESS_RE =
  /\b(successfully logged in|logged in successfully|already logged in|already authenticated|you are now logged in|you are already logged|authentication successful|login successful)\b/i;
const LOGIN_WRONG_RE =
  /\b(wrong password|incorrect password|invalid password|password is incorrect)\b/i;
const REGISTER_PROMPT_RE =
  /(?:please\s+register|\/register\s*[<\[("']?\s*password|\/reg\s*[<\[("']?\s*password)/i;

// --- Startup Validation ---
const missingEnv = [];
if (!DISCORD_TOKEN) missingEnv.push('DISCORD_TOKEN');
if (!DISCORD_CHANNEL_ID) missingEnv.push('DISCORD_CHANNEL_ID');
if (!MC_HOST) missingEnv.push('MC_HOST');
if (!MC_USERNAME) missingEnv.push('MC_USERNAME');
if (missingEnv.length > 0) {
  console.error(`Missing required environment variables: ${missingEnv.join(', ')}`);
  process.exit(1);
}
if (ALLOWED_USER_IDS.size === 0) {
  console.warn('Warning: ALLOWED_USER_ID is empty — !raw commands will be ignored until set.');
}
if (!MC_PASSWORD) {
  console.warn('Warning: MC_PASSWORD is empty — auto-/login is disabled until set.');
}

// --- Runtime State ---
let bot = null;
let isSpawned = false;
let mcState = 'Connecting';
let stealthState = 'Waiting';
let lastDisconnectReason = '';
let reconnectTimer = null;

// Per-connection auth & stealth state (reset on every reconnect)
let spawnCount = 0;
let isDead = false;
let isEquippingHead = false;
let warnedMissingHead = false;
let warnedRegisterPrompt = false;
let lastEquipErrorAt = 0;
let inventoryBound = false;
let loginAttempts = 0;
let loginConfirmed = false;
let loginFailedPermanently = false;
let lastLoginSentAt = 0;
let loginTimer = null;
let stealthCheckTimer = null;

// Discord board state
let statusMessageId = STATUS_MESSAGE_ID_ENV || loadState().messageId || null;
let updateDebounceTimer = null;
let isUpdatingBoard = false;
let needsAnotherUpdate = false;
let lastBoardSignature = '';
let lastPolledPlayers = '';
let maintenanceInterval = null;

const rawCapture = {
  active: false,
  lines: [],
  channel: null,
  timer: null,
  isAuthCmd: false,
  secrets: [],
};

// --- Crash Protection ---
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', redactSecrets(err?.message || err));
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', redactSecrets(err?.message || err));
});

// --- Helpers ---
function redactSecrets(text, extraSecrets = []) {
  let output = String(text || '');
  const secrets = [...extraSecrets];
  if (MC_PASSWORD) secrets.push(MC_PASSWORD);

  for (const secret of secrets) {
    if (secret && secret.length >= 3) {
      output = output.split(secret).join('[redacted]');
    }
  }
  return output;
}

function clearConnectionTimers() {
  if (loginTimer) {
    clearTimeout(loginTimer);
    loginTimer = null;
  }
  if (stealthCheckTimer) {
    clearTimeout(stealthCheckTimer);
    stealthCheckTimer = null;
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return {};
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveState(messageId) {
  try {
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ messageId, channelId: DISCORD_CHANNEL_ID }, null, 2),
      'utf8'
    );
  } catch (err) {
    console.warn('Could not save state.json:', err.message);
  }
}

// --- Keep-Alive Web Server (Start first for Render & UptimeRobot) ---
const app = express();

function sendHealth(req, res) {
  res.status(200).json({
    ok: true,
    mcState,
    stealthState,
    isDead,
    spawnCount,
    playersOnline: getOnlinePlayers().length,
    uptimeSeconds: Math.floor(process.uptime()),
  });
}

app.get('/', sendHealth);
app.get('/ping', sendHealth);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Keep-alive server listening on port ${PORT}`);
});

// --- Player List & Embed ---
function getOnlinePlayers() {
  if (!bot || !bot.players || !isSpawned) return [];
  const ownName = (bot.username || MC_USERNAME).toLowerCase();

  return Object.keys(bot.players)
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .filter((name) => !(HIDE_SELF_FROM_LIST && name.toLowerCase() === ownName))
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function extractChatText(node, depth = 0) {
  if (node == null || depth > 12) return '';
  if (typeof node === 'string') {
    if (depth === 0 && (node.startsWith('{') || node.startsWith('['))) {
      try {
        return extractChatText(JSON.parse(node), depth + 1);
      } catch {
        return node;
      }
    }
    return node;
  }
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) {
    return node.map((item) => extractChatText(item, depth + 1)).join('');
  }
  if (typeof node === 'object') {
    // Unwrap prismarine-nbt tagged values ({ type, value }) used in 1.20.5+/1.21+
    if (typeof node.type === 'string' && Object.prototype.hasOwnProperty.call(node, 'value')) {
      if (node.type === 'list' && node.value && Array.isArray(node.value.value)) {
        return extractChatText(node.value.value, depth + 1);
      }
      return extractChatText(node.value, depth + 1);
    }

    const parts = [];
    if (node[''] !== undefined) parts.push(extractChatText(node[''], depth + 1));

    const textVal = node.text !== undefined ? extractChatText(node.text, depth + 1) : '';
    if (textVal) parts.push(textVal);

    if (node.translate !== undefined && !textVal) {
      const tpl = extractChatText(node.translate, depth + 1);
      if (node.with !== undefined && node.with !== null) {
        const rawWith = node.with;
        const unwrappedWith =
          rawWith.type === 'list' && rawWith.value && Array.isArray(rawWith.value.value)
            ? rawWith.value.value
            : Array.isArray(rawWith)
              ? rawWith
              : [rawWith];
        const args = unwrappedWith.map((w) => extractChatText(w, depth + 1)).filter(Boolean);
        parts.push(
          tpl.includes('%') ? `${tpl} [${args.join(', ')}]` : `${tpl} ${args.join(' ')}`.trim()
        );
      } else {
        parts.push(tpl);
      }
    } else if (node.with !== undefined && node.with !== null) {
      parts.push(extractChatText(node.with, depth + 1));
    }

    if (node.extra !== undefined) parts.push(extractChatText(node.extra, depth + 1));
    return parts.join('');
  }
  return '';
}

function formatKickReason(reason) {
  const extracted = extractChatText(reason).replace(/§./g, '').replace(/\s+/g, ' ').trim();
  if (extracted) return redactSecrets(extracted);

  try {
    const fallback = JSON.stringify(reason);
    if (fallback && fallback !== '{}') {
      return redactSecrets(fallback.slice(0, 220));
    }
  } catch {}

  return redactSecrets(String(reason || 'Disconnected').replace(/§./g, '').trim());
}

function buildPlayersEmbed() {
  const players = getOnlinePlayers();
  const ownName = (bot?.username || MC_USERNAME).toLowerCase();

  const colors = {
    Online: 0x43d86d,       // Green left border matching the reference box
    Connecting: 0xfee75c,   // Yellow while connecting
    Reconnecting: 0xfee75c, // Yellow while reconnecting
    Offline: 0xed4245,      // Red when offline/kicked
  };

  let playersValue;
  if (mcState !== 'Online') {
    playersValue = lastDisconnectReason
      ? `*Unavailable — ${lastDisconnectReason.slice(0, 120)}*`
      : '*Waiting for server connection...*';
  } else if (players.length === 0) {
    playersValue = '*No players online*';
  } else {
    const lines = players.map((name) =>
      name.toLowerCase() === ownName ? `\`${name}\` (bot)` : `\`${name}\``
    );

    const kept = [];
    let length = 0;
    for (const line of lines) {
      const extra = line.length + (kept.length ? 1 : 0);
      if (length + extra > 960) {
        kept.push(`*...and ${lines.length - kept.length} more*`);
        break;
      }
      kept.push(line);
      length += extra;
    }
    playersValue = kept.join('\n');
  }

  const embed = new EmbedBuilder()
    .setColor(colors[mcState] || 0x43d86d)
    .setTitle('Online Players')
    .addFields(
      { name: 'Connection', value: `\`${mcState}\``, inline: true },
      { name: 'Count', value: `\`${mcState === 'Online' ? players.length : 0}\``, inline: true },
      { name: 'Players', value: playersValue, inline: false }
    )
    .setTimestamp();

  return { embed, players };
}

// --- Discord Client ---
const discord = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

async function resolveStatusMessage(channel) {
  if (statusMessageId) {
    try {
      return await channel.messages.fetch(statusMessageId);
    } catch (err) {
      if (err.code === 10008) {
        console.warn('Previous embed message was deleted; will recreate it once.');
        statusMessageId = null;
      } else {
        throw err;
      }
    }
  }

  const recent = await channel.messages.fetch({ limit: 30 });
  const existing = recent.find(
    (msg) => msg.author.id === discord.user.id && msg.embeds.length > 0
  );

  if (existing) {
    statusMessageId = existing.id;
    saveState(existing.id);
    console.log(`Reusing existing embed box message ID: ${existing.id}`);
    return existing;
  }

  return null;
}

function scheduleBoardUpdate(delayMs = 1200) {
  if (updateDebounceTimer) clearTimeout(updateDebounceTimer);
  updateDebounceTimer = setTimeout(() => {
    updateDebounceTimer = null;
    updateStatusBoard(false);
  }, delayMs);
}

async function updateStatusBoard(force = false) {
  if (!discord.isReady()) return;

  if (isUpdatingBoard) {
    needsAnotherUpdate = true;
    return;
  }

  isUpdatingBoard = true;
  try {
    const { embed, players } = buildPlayersEmbed();
    const signature = JSON.stringify({
      mcState,
      players,
      reason: mcState === 'Online' ? '' : lastDisconnectReason.slice(0, 120),
    });

    if (!force && signature === lastBoardSignature) {
      return;
    }

    const channel = await discord.channels.fetch(DISCORD_CHANNEL_ID);
    if (!channel || !channel.isTextBased()) {
      console.error('DISCORD_CHANNEL_ID is not a text-based channel.');
      return;
    }

    const existingMsg = await resolveStatusMessage(channel);
    if (existingMsg) {
      await existingMsg.edit({ embeds: [embed] });
    } else {
      const sent = await channel.send({ embeds: [embed] });
      statusMessageId = sent.id;
      saveState(sent.id);
      console.log(
        `Created status box message ID: ${sent.id} (optional: add as STATUS_MESSAGE_ID on Render)`
      );
    }

    lastBoardSignature = signature;
    lastPolledPlayers = players.join(',');
  } catch (err) {
    console.error('Failed to update player board:', err?.message || err);
  } finally {
    isUpdatingBoard = false;
    if (needsAnotherUpdate) {
      needsAnotherUpdate = false;
      scheduleBoardUpdate(1000);
    }
  }
}

// --- Stealth Head + Hold-Crouch Logic ---
function hasStealthHeadEquipped(targetBot) {
  if (!targetBot || !targetBot.inventory || !targetBot.inventory.slots) return false;
  const headSlot = targetBot.getEquipmentDestSlot('head');
  const worn = targetBot.inventory.slots[headSlot];
  return Boolean(worn && STEALTH_HEAD_SET.has(worn.name));
}

function setCrouch(targetBot, shouldCrouch, force = false) {
  if (!targetBot || bot !== targetBot || !isSpawned) return;
  try {
    if (force || targetBot.getControlState('sneak') !== shouldCrouch) {
      targetBot.setControlState('sneak', shouldCrouch);
    }
  } catch (err) {
    console.warn('Could not update crouch state:', err?.message || err);
  }
}

async function ensureStealthState(targetBot = bot, forceSneak = false) {
  if (!targetBot || targetBot !== bot || !isSpawned) return;

  // Skip crouch and head-equip logic while on the death screen
  if (isDead || (targetBot.health !== undefined && targetBot.health <= 0)) {
    if (stealthState !== 'Dead (Death Screen)') {
      console.log('Bot is on the death screen — skipping crouch and head equip.');
    }
    isDead = true;
    stealthState = 'Dead (Death Screen)';
    warnedMissingHead = false;
    setCrouch(targetBot, false, false);
    return;
  }

  if (!targetBot.inventory || !targetBot.inventory.slots) return;

  // 1. If a stealth head is already equipped, stop crouching
  if (hasStealthHeadEquipped(targetBot)) {
    if (stealthState !== 'Head Equipped') {
      const headSlot = targetBot.getEquipmentDestSlot('head');
      const wornName = targetBot.inventory.slots[headSlot]?.name || 'head';
      console.log(`Stealth active: wearing ${wornName} — crouch released.`);
    }
    stealthState = 'Head Equipped';
    warnedMissingHead = false;
    setCrouch(targetBot, false, forceSneak);
    return;
  }

  // 2. Otherwise, hold crouch right away until a head is verified worn
  setCrouch(targetBot, true, forceSneak);
  stealthState = 'Crouching (No Head)';

  if (isEquippingHead) return;

  // 3. Look for a head/skull or carved pumpkin in inventory to equip
  const items = targetBot.inventory.items();
  let bestItem = null;
  for (const itemName of STEALTH_HEAD_PRIORITY) {
    const match = items.find((item) => item.name === itemName);
    if (match) {
      bestItem = match;
      break;
    }
  }

  if (!bestItem) {
    if (!warnedMissingHead) {
      console.log('No head/skull or carved_pumpkin yet — holding crouch until one is obtained.');
      warnedMissingHead = true;
    }
    return;
  }

  warnedMissingHead = false;
  isEquippingHead = true;
  try {
    await targetBot.equip(bestItem, 'head');
    if (bot !== targetBot || !isSpawned || isDead) return;

    // Only release crouch after confirming the head is actually in the helmet slot
    if (hasStealthHeadEquipped(targetBot)) {
      stealthState = 'Head Equipped';
      setCrouch(targetBot, false, true);
      console.log(`Equipped ${bestItem.name} on head slot — released crouch.`);
    } else {
      stealthState = 'Crouching (No Head)';
      setCrouch(targetBot, true, true);
    }
  } catch (err) {
    const now = Date.now();
    if (now - lastEquipErrorAt > 30000) {
      lastEquipErrorAt = now;
      console.warn('Could not equip head yet (staying crouched):', err?.message || err);
    }
    if (bot === targetBot && isSpawned && !isDead) {
      stealthState = 'Crouching (No Head)';
      setCrouch(targetBot, true, true);
    }
  } finally {
    if (bot === targetBot) {
      isEquippingHead = false;
    }
  }
}

// --- Auto /login Logic ---
function scheduleAutoLogin(currentBot, delayMs = MC_LOGIN_DELAY_MS) {
  if (!MC_PASSWORD || bot !== currentBot) return;
  if (loginConfirmed || loginFailedPermanently || loginAttempts >= 2) return;
  if (loginTimer) clearTimeout(loginTimer);

  loginTimer = setTimeout(() => {
    loginTimer = null;
    sendAutoLogin(currentBot);
  }, delayMs);
}

function sendAutoLogin(currentBot) {
  if (!MC_PASSWORD || bot !== currentBot || !isSpawned) return;
  if (loginConfirmed || loginFailedPermanently || loginAttempts >= 2) return;

  const now = Date.now();
  if (loginAttempts > 0 && now - lastLoginSentAt < 4000) return;

  loginAttempts += 1;
  lastLoginSentAt = now;
  console.log(`Sending automatic /login command (attempt ${loginAttempts}/2)...`);
  currentBot.chat(`/login ${MC_PASSWORD}`);

  // Re-check crouch/head shortly after login in case a lobby teleport resets player state
  setTimeout(() => ensureStealthState(currentBot, true), 1500);
  setTimeout(() => ensureStealthState(currentBot, false), 4000);
}

// --- Raw Command Reply Capture ---
function flushRawCapture() {
  if (rawCapture.timer) {
    clearTimeout(rawCapture.timer);
    rawCapture.timer = null;
  }
  if (!rawCapture.active) return;

  const { lines, channel, isAuthCmd, secrets } = rawCapture;
  rawCapture.active = false;
  rawCapture.lines = [];
  rawCapture.channel = null;
  rawCapture.isAuthCmd = false;
  rawCapture.secrets = [];

  if (!channel || lines.length === 0) return;

  let text = redactSecrets(lines.join('\n').replace(/`/g, "'"), isAuthCmd ? secrets : []);
  if (text.length > 1800) text = text.slice(0, 1800) + '\n...';

  channel
    .send(`\`\`\`\n${text}\n\`\`\``)
    .catch((err) => console.warn('Could not send raw reply:', err.message));
}

function startRawCapture(channel, isAuthCmd, rawCmd) {
  if (rawCapture.timer) clearTimeout(rawCapture.timer);
  rawCapture.active = true;
  rawCapture.lines = [];
  rawCapture.channel = channel;
  rawCapture.isAuthCmd = isAuthCmd;
  rawCapture.secrets = isAuthCmd ? rawCmd.split(/\s+/).slice(1) : [];
  rawCapture.timer = setTimeout(flushRawCapture, 2500);
}

// --- Minecraft Bot Connection ---
function scheduleReconnect() {
  if (reconnectTimer) return;
  console.log(`Reconnecting to Minecraft in ${RECONNECT_DELAY_MS / 1000}s...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToMinecraft();
  }, RECONNECT_DELAY_MS);
}

function connectToMinecraft() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearConnectionTimers();

  // Reset per-connection auth & stealth flags
  isSpawned = false;
  spawnCount = 0;
  isDead = false;
  isEquippingHead = false;
  warnedMissingHead = false;
  warnedRegisterPrompt = false;
  lastEquipErrorAt = 0;
  inventoryBound = false;
  loginAttempts = 0;
  loginConfirmed = false;
  loginFailedPermanently = false;
  lastLoginSentAt = 0;
  stealthState = 'Waiting';
  mcState = lastDisconnectReason ? 'Reconnecting' : 'Connecting';

  scheduleBoardUpdate(300);

  console.log(`Connecting to ${MC_HOST}:${MC_PORT} as ${MC_USERNAME}...`);

  const currentBot = mineflayer.createBot({
    host: MC_HOST,
    port: MC_PORT,
    username: MC_USERNAME,
    version: MC_VERSION,
    auth: MC_AUTH,
    respawn: false,             // Stay on the death screen instead of auto-respawning
    checkTimeoutInterval: 60000 // Allow up to 60s before timing out on lag spikes
  });

  bot = currentBot;

  currentBot.on('spawn', () => {
    if (bot !== currentBot) return;
    isSpawned = true;
    mcState = 'Online';
    lastDisconnectReason = '';
    spawnCount += 1;

    const pos = currentBot.entity?.position;
    const coords = pos
      ? ` at ${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}`
      : '';
    const dim = currentBot.game?.dimension || 'unknown';
    console.log(
      spawnCount === 1
        ? `Spawned as ${currentBot.username} on ${MC_HOST}:${MC_PORT} (${dim}${coords})`
        : `Re-spawned / world changed #${spawnCount} (${dim}${coords})`
    );

    scheduleBoardUpdate(1200);

    // Watch inventory changes so picking up/receiving or losing a head reacts immediately
    if (!inventoryBound && currentBot.inventory) {
      inventoryBound = true;
      currentBot.inventory.on('updateSlot', () => {
        if (bot !== currentBot || !isSpawned || isEquippingHead || isDead) return;
        if (stealthCheckTimer) clearTimeout(stealthCheckTimer);
        stealthCheckTimer = setTimeout(() => {
          stealthCheckTimer = null;
          ensureStealthState(currentBot, false);
        }, 250);
      });
    }

    // Apply stealth right away (skips if already dead, otherwise crouches until head is worn)
    ensureStealthState(currentBot, true);

    // Queue automatic /login once per connection
    if (MC_PASSWORD && !loginConfirmed && !loginFailedPermanently && loginAttempts === 0) {
      scheduleAutoLogin(currentBot, MC_LOGIN_DELAY_MS);
    }
  });

  currentBot.on('health', () => {
    if (bot !== currentBot) return;
    if (currentBot.health !== undefined && currentBot.health <= 0) {
      if (!isDead) {
        isDead = true;
        stealthState = 'Dead (Death Screen)';
        warnedMissingHead = false;
        setCrouch(currentBot, false, false);
        console.log('Health reached 0 — staying on death screen while tracking players.');
      }
    } else if (isDead && currentBot.health > 0) {
      isDead = false;
      console.log('Bot is alive again — resuming stealth checks.');
      setTimeout(() => ensureStealthState(currentBot, true), 500);
    }
  });

  currentBot.on('death', () => {
    if (bot !== currentBot) return;
    isDead = true;
    stealthState = 'Dead (Death Screen)';
    warnedMissingHead = false;
    setCrouch(currentBot, false, false);

    const pos = currentBot.entity?.position;
    const coords = pos
      ? ` at ${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}`
      : '';
    console.warn(`Bot died${coords} — staying on the death screen while tracking players.`);
  });

  currentBot.on('respawn', () => {
    if (bot !== currentBot) return;
    setTimeout(() => {
      if (bot !== currentBot || !isSpawned) return;
      if (currentBot.health !== undefined && currentBot.health <= 0) {
        isDead = true;
        stealthState = 'Dead (Death Screen)';
        return;
      }
      isDead = false;
      ensureStealthState(currentBot, true);
    }, 500);
  });

  currentBot.on('playerCollect', (collector) => {
    if (bot !== currentBot || isDead) return;
    if (currentBot.entity && collector && collector.id === currentBot.entity.id) {
      setTimeout(() => ensureStealthState(currentBot, false), 400);
    }
  });

  currentBot.on('playerJoined', () => {
    if (bot !== currentBot) return;
    scheduleBoardUpdate(1200);
  });

  currentBot.on('playerLeft', () => {
    if (bot !== currentBot) return;
    scheduleBoardUpdate(1200);
  });

  currentBot.on('messagestr', (msg) => {
    if (bot !== currentBot) return;
    const clean = String(msg || '').replace(/§./g, '').trim();
    if (!clean) return;

    if (rawCapture.active && rawCapture.lines.length < 5) {
      rawCapture.lines.push(clean);
    }

    // Diagnostic logs for deaths and post-login server replies
    const botNameLower = (currentBot.username || MC_USERNAME).toLowerCase();
    if (
      clean.toLowerCase().includes(botNameLower) &&
      /(died|slain|killed|shot|blown|blew up|fell|drowned|burned|burnt|lava|void|starved|suffocat|hit the ground|tried to swim|withered|crushed|squished|kinetic|frozen|magic)/i.test(clean)
    ) {
      console.warn(`Death message: ${redactSecrets(clean)}`);
    } else if (!loginConfirmed && loginAttempts > 0 && Date.now() - lastLoginSentAt < 10000) {
      console.log(`Post-login chat: ${redactSecrets(clean).slice(0, 140)}`);
    }

    // Auto-login state tracking
    if (LOGIN_PROMPT_RE.test(clean)) {
      if (MC_PASSWORD && !loginConfirmed && !loginFailedPermanently && loginAttempts < 2) {
        const delay = loginAttempts === 0 ? 800 : 1200;
        scheduleAutoLogin(currentBot, delay);
      }
    } else if (LOGIN_WRONG_RE.test(clean)) {
      loginFailedPermanently = true;
      if (loginTimer) {
        clearTimeout(loginTimer);
        loginTimer = null;
      }
      console.error('Auto-login rejected by server — check MC_PASSWORD in Render env.');
    } else if (LOGIN_SUCCESS_RE.test(clean)) {
      if (!loginConfirmed) {
        loginConfirmed = true;
        if (loginTimer) {
          clearTimeout(loginTimer);
          loginTimer = null;
        }
        console.log('Server confirmed login.');
        setTimeout(() => ensureStealthState(currentBot, true), 1200);
      }
    } else if (REGISTER_PROMPT_RE.test(clean) && !warnedRegisterPrompt) {
      warnedRegisterPrompt = true;
      console.warn(
        'Server asked to /register — send "!raw /register <password> <password>" if this account is new.'
      );
    }
  });

  currentBot.on('kicked', (reason) => {
    if (bot !== currentBot) return;
    lastDisconnectReason = formatKickReason(reason);
    isSpawned = false;
    mcState = 'Offline';
    stealthState = 'Waiting';
    clearConnectionTimers();
    console.warn(`Kicked: ${lastDisconnectReason}`);
    scheduleBoardUpdate(400);
  });

  currentBot.on('error', (err) => {
    if (bot !== currentBot) return;
    lastDisconnectReason = redactSecrets(err?.message || 'Connection error');
    console.error('Minecraft error:', lastDisconnectReason);
  });

  currentBot.on('end', (reason) => {
    if (bot !== currentBot) return;
    isSpawned = false;
    mcState = 'Reconnecting';
    stealthState = 'Waiting';
    clearConnectionTimers();
    flushRawCapture();
    console.warn(`Disconnected (end): ${redactSecrets(reason || 'no reason given')}`);
    scheduleBoardUpdate(500);
    scheduleReconnect();
  });
}

// --- Discord Events ---
discord.once(Events.ClientReady, async () => {
  console.log(`Discord bot logged in as ${discord.user.tag}`);

  await updateStatusBoard(true);
  connectToMinecraft();

  // Safety-net sync for player board and crouch/head state
  if (!maintenanceInterval) {
    maintenanceInterval = setInterval(() => {
      if (!isSpawned) return;
      ensureStealthState(bot, false);

      const currentSnapshot = getOnlinePlayers().join(',');
      if (currentSnapshot !== lastPolledPlayers) {
        scheduleBoardUpdate(500);
      }
    }, 3000);
  }
});

discord.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (message.channel.id !== DISCORD_CHANNEL_ID) return;

  if (message.content !== '!raw' && !message.content.startsWith('!raw ')) return;

  if (!ALLOWED_USER_IDS.has(message.author.id)) {
    return;
  }

  const rawCmd = message.content.slice(4).trim();
  if (!rawCmd) {
    await message.reply('Usage: `!raw /command` or `!raw chat message`').catch(() => {});
    return;
  }

  const isAuthCmd = /^\/(login|l|register|reg|changepassword|cp)\b/i.test(rawCmd);

  if (isAuthCmd) {
    await message.delete().catch(() => {});
  }

  if (!bot || !isSpawned) {
    if (!isAuthCmd) await message.react('⚠️').catch(() => {});
    const warnMsg = await message.channel
      .send('⚠️ Bot is currently offline or reconnecting.')
      .catch(() => null);
    if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 5000);
    return;
  }

  try {
    // Prevent auto-login timer from double-sending if you run /login manually
    if (/^\/(login|l)\b/i.test(rawCmd)) {
      loginAttempts = 2;
      if (loginTimer) {
        clearTimeout(loginTimer);
        loginTimer = null;
      }
    }

    startRawCapture(message.channel, isAuthCmd, rawCmd);
    bot.chat(rawCmd);

    if (isAuthCmd) {
      console.log('Executed sensitive auth command via !raw.');
      const note = await message.channel
        .send('✅ Auth command sent (message removed if bot has permission).')
        .catch(() => null);
      if (note) setTimeout(() => note.delete().catch(() => {}), 5000);
    } else {
      console.log(`Executed !raw: ${rawCmd}`);
      await message.react('✅').catch(() => {});
    }

    // Re-check stealth head/crouch shortly after command execution
    setTimeout(() => ensureStealthState(bot, false), 2500);
  } catch (err) {
    console.error('Failed to send !raw command:', redactSecrets(err?.message || err));
    if (!isAuthCmd) await message.react('❌').catch(() => {});
  }
});

discord.login(DISCORD_TOKEN).catch((err) => {
  console.error('Discord login failed:', err?.message || err);
  process.exit(1);
});
