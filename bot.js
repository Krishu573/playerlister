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

// --- Runtime State ---
let bot = null;
let isSpawned = false;
let mcState = 'Connecting';
let lastDisconnectReason = '';
let reconnectTimer = null;
let isEquippingHead = false;
let warnedMissingHead = false;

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
  console.error('Unhandled rejection:', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err?.message || err);
});

// --- Local State Helper ---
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
    playersOnline: getOnlinePlayers().length,
    uptimeSeconds: Math.floor(process.uptime()),
  });
}

app.get('/', sendHealth);
app.get('/ping', sendHealth);

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Keep-alive server listening on port ${PORT}`);
});

// --- Helper Functions ---
function getOnlinePlayers() {
  if (!bot || !bot.players || !isSpawned) return [];
  const ownName = (bot.username || MC_USERNAME).toLowerCase();

  return Object.keys(bot.players)
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .filter((name) => !(HIDE_SELF_FROM_LIST && name.toLowerCase() === ownName))
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function formatKickReason(reason) {
  try {
    const obj = typeof reason === 'string' ? JSON.parse(reason) : reason;
    if (obj && typeof obj === 'object') {
      const parts = [];
      if (typeof obj.text === 'string' && obj.text) parts.push(obj.text);
      if (Array.isArray(obj.extra)) {
        for (const extra of obj.extra) {
          if (typeof extra === 'string') parts.push(extra);
          else if (extra && typeof extra.text === 'string') parts.push(extra.text);
        }
      }
      const joined = parts.join('').replace(/§./g, '').trim();
      if (joined) return joined;
    }
    return String(reason || 'Disconnected').replace(/§./g, '').trim();
  } catch {
    return String(reason || 'Disconnected').replace(/§./g, '').trim();
  }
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
  // 1. Try saved / env message ID first
  if (statusMessageId) {
    try {
      return await channel.messages.fetch(statusMessageId);
    } catch (err) {
      // Only forget the ID if the message was actually deleted (code 10008)
      if (err.code === 10008) {
        console.warn('Previous embed message was deleted; will recreate it once.');
        statusMessageId = null;
      } else {
        throw err;
      }
    }
  }

  // 2. Fallback scan of recent messages so Render restarts never create duplicates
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
      console.log(`Created status box message ID: ${sent.id} (optional: add as STATUS_MESSAGE_ID on Render)`);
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

// --- Stealth Head Equip Logic ---
async function ensureHeadEquipped(targetBot = bot) {
  if (!targetBot || targetBot !== bot || !isSpawned || isEquippingHead) return;
  if (!targetBot.inventory) return;

  try {
    const headSlot = targetBot.getEquipmentDestSlot('head');
    const currentlyWorn = targetBot.inventory.slots[headSlot];

    if (currentlyWorn && STEALTH_HEAD_SET.has(currentlyWorn.name)) {
      warnedMissingHead = false;
      return;
    }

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
        console.warn('No head/skull or carved_pumpkin found in bot inventory for Locator Bar hiding.');
        warnedMissingHead = true;
      }
      return;
    }

    warnedMissingHead = false;
    isEquippingHead = true;
    await targetBot.equip(bestItem, 'head');
    console.log(`Equipped ${bestItem.name} on head slot to hide location.`);
  } catch (err) {
    console.warn('Could not equip head:', err?.message || err);
  } finally {
    isEquippingHead = false;
  }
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

  let text = lines.join('\n').replace(/`/g, "'");
  if (isAuthCmd) {
    for (const secret of secrets) {
      if (secret.length >= 3) {
        text = text.split(secret).join('[redacted]');
      }
    }
  }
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

  mcState = lastDisconnectReason ? 'Reconnecting' : 'Connecting';
  isSpawned = false;
  scheduleBoardUpdate(300);

  console.log(`Connecting to ${MC_HOST}:${MC_PORT} as ${MC_USERNAME}...`);

  const currentBot = mineflayer.createBot({
    host: MC_HOST,
    port: MC_PORT,
    username: MC_USERNAME,
    version: MC_VERSION,
    auth: MC_AUTH,
  });

  bot = currentBot;

  currentBot.on('spawn', () => {
    if (bot !== currentBot) return;
    isSpawned = true;
    mcState = 'Online';
    lastDisconnectReason = '';
    console.log(`Spawned as ${currentBot.username} on ${MC_HOST}:${MC_PORT}`);

    scheduleBoardUpdate(1200);
    setTimeout(() => ensureHeadEquipped(currentBot), 1500);
  });

  currentBot.on('respawn', () => {
    if (bot !== currentBot) return;
    setTimeout(() => ensureHeadEquipped(currentBot), 1500);
  });

  currentBot.on('playerCollect', (collector) => {
    if (bot !== currentBot) return;
    if (currentBot.entity && collector && collector.id === currentBot.entity.id) {
      setTimeout(() => ensureHeadEquipped(currentBot), 600);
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
  });

  currentBot.on('kicked', (reason) => {
    if (bot !== currentBot) return;
    lastDisconnectReason = formatKickReason(reason);
    isSpawned = false;
    mcState = 'Offline';
    console.warn(`Kicked: ${lastDisconnectReason}`);
    scheduleBoardUpdate(400);
  });

  currentBot.on('error', (err) => {
    if (bot !== currentBot) return;
    lastDisconnectReason = err?.message || 'Connection error';
    console.error('Minecraft error:', lastDisconnectReason);
  });

  currentBot.on('end', () => {
    if (bot !== currentBot) return;
    isSpawned = false;
    mcState = 'Reconnecting';
    flushRawCapture();
    scheduleBoardUpdate(500);
    scheduleReconnect();
  });
}

// --- Discord Events ---
discord.once(Events.ClientReady, async () => {
  console.log(`Discord bot logged in as ${discord.user.tag}`);

  await updateStatusBoard(true);
  connectToMinecraft();

  // Safety-net sync (catches silent tab-list updates & re-equips head if missing)
  if (!maintenanceInterval) {
    maintenanceInterval = setInterval(() => {
      if (!isSpawned) return;
      ensureHeadEquipped(bot);

      const currentSnapshot = getOnlinePlayers().join(',');
      if (currentSnapshot !== lastPolledPlayers) {
        scheduleBoardUpdate(500);
      }
    }, 15000);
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

    // Re-check head slot shortly after (helps after /login or /give commands)
    setTimeout(() => ensureHeadEquipped(bot), 3000);
  } catch (err) {
    console.error('Failed to send !raw command:', err?.message || err);
    if (!isAuthCmd) await message.react('❌').catch(() => {});
  }
});

discord.login(DISCORD_TOKEN).catch((err) => {
  console.error('Discord login failed:', err?.message || err);
  process.exit(1);
});
