// ===== Public AI Moderation Bot (Cloudflare Worker) =====
// KV binding required: CONFIG
// Secret required: TELEGRAM_BOT_TOKEN
// Owner (super admin) Telegram ID:
const OWNER_ID = 8276772586;

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Bot is running.', { status: 200 });
    const update = await request.json();

    try {
      if (update.my_chat_member) {
        await handleMyChatMember(update.my_chat_member, env);
        return new Response('ok');
      }
      if (update.message) {
        await handleMessage(update.message, env);
        return new Response('ok');
      }
    } catch (e) {
      console.log('Error: ' + e.message);
    }
    return new Response('ok');
  }
};

// ---------- Bot added/removed from a group ----------

async function handleMyChatMember(cm, env) {
  const chat = cm.chat;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;

  const newStatus = cm.new_chat_member.status;
  if (newStatus !== 'administrator' && newStatus !== 'member') return; // bot removed/left, ignore

  const addedBy = cm.from; // the person who added/promoted the bot
  const required = await getRequiredChannels(env);

  if (required.length === 0) {
    // no gate configured, auto-verify
    await setGroupConfig(env, chat.id, defaultGroupConfig(addedBy.id));
    return;
  }

  const missing = await getMissingChannels(env, addedBy.id, required);

  if (missing.length > 0) {
    await setGroupConfig(env, chat.id, { ...defaultGroupConfig(addedBy.id), verified: false });
    await sendMessage(env, chat.id,
      `To use this bot, the admin who added it (${addedBy.first_name}) must join our channel(s) first:\n` +
      missing.map(c => `https://t.me/${c.replace('@', '')}`).join('\n') +
      `\n\nAfter joining, send /verify in this group.`);
  } else {
    await setGroupConfig(env, chat.id, { ...defaultGroupConfig(addedBy.id), verified: true });
    await sendMessage(env, chat.id, 'Bot activated! Send /help to see admin commands.');
  }
}

async function getMissingChannels(env, userId, required) {
  const missing = [];
  for (const channel of required) {
    const ok = await isChannelMember(env, channel, userId);
    if (!ok) missing.push(channel);
  }
  return missing;
}

async function isChannelMember(env, channelUsername, userId) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChatMember?chat_id=${channelUsername}&user_id=${userId}`);
    const data = await res.json();
    if (!data.ok) return false;
    const status = data.result.status;
    return ['creator', 'administrator', 'member'].includes(status);
  } catch (e) {
    return false;
  }
}

// ---------- Messages ----------

async function handleMessage(message, env) {
  const chatId = message.chat.id;
  const chatType = message.chat.type;
  const userId = message.from.id;
  const text = (message.text || '').trim();

  // Owner-only commands (private chat with the bot)
  if (userId === OWNER_ID && chatType === 'private' && text.startsWith('/')) {
    const reply = await handleOwnerCommand(text, env);
    if (reply) { await sendMessage(env, chatId, reply); return; }
  }

  if (chatType !== 'group' && chatType !== 'supergroup') return;

  let group = await getGroupConfig(env, chatId);
  if (!group) return; // bot not properly set up in this group yet

  // /verify command re-checks force-sub for the group's admin
  if (text === '/verify') {
    const required = await getRequiredChannels(env);
    const missing = await getMissingChannels(env, group.addedBy, required);
    if (missing.length === 0) {
      group.verified = true;
      await setGroupConfig(env, chatId, group);
      await sendMessage(env, chatId, 'Verified! Bot is now active.');
    } else {
      await sendMessage(env, chatId, 'Still not joined: ' + missing.join(', '));
    }
    return;
  }

  if (!group.verified) return; // silently inactive until verified

  const isAdmin = await isGroupAdmin(env, chatId, userId);

  // Group admin commands
  if (isAdmin && text.startsWith('/')) {
    const reply = await handleGroupAdminCommand(text, group, env, chatId, message);
    if (reply) { await sendMessage(env, chatId, reply); return; }
  }

  // New members -> welcome
  if (message.new_chat_members && message.new_chat_members.length > 0) {
    for (const member of message.new_chat_members) {
      await sendMessage(env, chatId, group.welcome.replace('{name}', member.first_name));
    }
    return;
  }

  // Spam/abuse check on normal text messages
  if (text && group.spamAI) {
    const isSpam = await checkSpam(text, env);
    if (isSpam) {
      await deleteMessage(env, chatId, message.message_id);
      const warnCount = await addWarning(env, chatId, userId);
      if (warnCount >= group.warnLimit) {
        await muteUser(env, chatId, userId, 60 * 60); // 1 hour mute
        await sendMessage(env, chatId, `${message.from.first_name} has been muted for repeated spam.`);
      } else {
        await sendMessage(env, chatId, `${message.from.first_name}, that message was removed (warning ${warnCount}/${group.warnLimit}).`);
      }
    }
  }
}

// ---------- Owner commands ----------

async function handleOwnerCommand(text, env) {
  const parts = text.split(' ');
  const cmd = parts[0];

  if (cmd === '/setrequired') {
    const channels = parts.slice(1); // e.g. /setrequired @channel1 @channel2
    await env.CONFIG.put('required_channels', JSON.stringify(channels));
    return `Required channels set: ${channels.join(', ') || '(none)'}`;
  }
  if (cmd === '/setaikey') {
    const provider = parts[1], key = parts[2];
    const ai = await getAIConfig(env);
    if (provider === 'groq') ai.groqApiKey = key;
    else if (provider === 'gemini') ai.geminiApiKey = key;
    else return 'Use: /setaikey groq|gemini <key>';
    await saveAIConfig(env, ai);
    return `${provider} key updated`;
  }
  if (cmd === '/setaiprovider') {
    const ai = await getAIConfig(env);
    ai.activeProvider = parts[1];
    await saveAIConfig(env, ai);
    return `AI provider set to ${parts[1]}`;
  }
  if (cmd === '/globalstatus') {
    const required = await getRequiredChannels(env);
    const ai = await getAIConfig(env);
    return `Required channels: ${required.join(', ') || 'none'}\nAI provider: ${ai.activeProvider}\nGroq key: ${ai.groqApiKey ? 'set' : 'NOT SET'}\nGemini key: ${ai.geminiApiKey ? 'set' : 'NOT SET'}`;
  }
  if (cmd === '/help') {
    return ['/setrequired @ch1 @ch2', '/setaiprovider groq|gemini', '/setaikey groq|gemini <key>', '/globalstatus'].join('\n');
  }
  return null;
}

// ---------- Group admin commands ----------

async function handleGroupAdminCommand(text, group, env, chatId, message) {
  const parts = text.split(' ');
  const cmd = parts[0];

  if (cmd === '/setwelcome') {
    group.welcome = text.slice('/setwelcome '.length);
    await setGroupConfig(env, chatId, group);
    return 'Welcome message updated';
  }
  if (cmd === '/setrules') {
    group.rules = text.slice('/setrules '.length);
    await setGroupConfig(env, chatId, group);
    return 'Rules updated';
  }
  if (cmd === '/rules') {
    return group.rules || 'No rules set.';
  }
  if (cmd === '/togglespam') {
    group.spamAI = !group.spamAI;
    await setGroupConfig(env, chatId, group);
    return `Spam AI filter: ${group.spamAI ? 'ON' : 'OFF'}`;
  }
  if (cmd === '/setwarnlimit') {
    group.warnLimit = parseInt(parts[1]) || 3;
    await setGroupConfig(env, chatId, group);
    return `Warn limit set to ${group.warnLimit}`;
  }
  if (cmd === '/ban' && message.reply_to_message) {
    const targetId = message.reply_to_message.from.id;
    await banUser(env, chatId, targetId);
    return 'User banned.';
  }
  if (cmd === '/mute' && message.reply_to_message) {
    const targetId = message.reply_to_message.from.id;
    await muteUser(env, chatId, targetId, 60 * 60);
    return 'User muted for 1 hour.';
  }
  if (cmd === '/unmute' && message.reply_to_message) {
    const targetId = message.reply_to_message.from.id;
    await unmuteUser(env, chatId, targetId);
    return 'User unmuted.';
  }
  if (cmd === '/help') {
    return ['/setwelcome <text>', '/setrules <text>', '/rules', '/togglespam',
      '/setwarnlimit <n>', '/ban (reply)', '/mute (reply)', '/unmute (reply)'].join('\n');
  }
  return null;
}

// ---------- Group config ----------

function defaultGroupConfig(addedByUserId) {
  return {
    verified: true,
    welcome: 'Welcome {name}!',
    rules: '',
    spamAI: true,
    warnLimit: 3,
    addedBy: addedByUserId
  };
}

async function getGroupConfig(env, chatId) {
  return await env.CONFIG.get(`group:${chatId}`, 'json');
}

async function setGroupConfig(env, chatId, config) {
  await env.CONFIG.put(`group:${chatId}`, JSON.stringify(config));
}

async function getRequiredChannels(env) {
  const stored = await env.CONFIG.get('required_channels', 'json');
  return stored || [];
}

// ---------- AI config (global, owner-set) ----------

async function getAIConfig(env) {
  const stored = await env.CONFIG.get('ai_config', 'json');
  if (stored) return stored;
  const def = { activeProvider: 'groq', groqApiKey: '', groqModel: 'openai/gpt-oss-20b', geminiApiKey: '', geminiModel: 'gemini-2.5-flash' };
  await saveAIConfig(env, def);
  return def;
}

async function saveAIConfig(env, ai) {
  await env.CONFIG.put('ai_config', JSON.stringify(ai));
}

// ---------- Spam detection ----------

async function checkSpam(text, env) {
  const ai = await getAIConfig(env);
  const prompt = 'Reply with only YES or NO. Is the following message spam, a scam, an ad, or abusive/offensive language?\n\nMessage: ' + text;
  try {
    let answer;
    if (ai.activeProvider === 'groq' && ai.groqApiKey) {
      answer = await callGroqRaw(prompt, ai);
    } else if (ai.geminiApiKey) {
      answer = await callGeminiRaw(prompt, ai);
    } else {
      return false; // no AI key set, skip filtering
    }
    return answer.trim().toUpperCase().startsWith('YES');
  } catch (e) {
    return false;
  }
}

async function callGroqRaw(prompt, ai) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${ai.groqApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: ai.groqModel, messages: [{ role: 'user', content: prompt }] })
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.choices[0].message.content;
}

async function callGeminiRaw(prompt, ai) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${ai.geminiModel}:generateContent?key=${ai.geminiApiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] })
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.candidates[0].content.parts[0].text;
}

// ---------- Warnings ----------

async function addWarning(env, chatId, userId) {
  const key = `warn:${chatId}:${userId}`;
  const current = parseInt(await env.CONFIG.get(key)) || 0;
  const updated = current + 1;
  await env.CONFIG.put(key, String(updated), { expirationTtl: 60 * 60 * 24 * 30 });
  return updated;
}

// ---------- Telegram admin actions ----------

async function isGroupAdmin(env, chatId, userId) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getChatMember?chat_id=${chatId}&user_id=${userId}`);
    const data = await res.json();
    return data.ok && ['creator', 'administrator'].includes(data.result.status);
  } catch (e) {
    return false;
  }
}

async function deleteMessage(env, chatId, messageId) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/deleteMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId })
  });
}

async function muteUser(env, chatId, userId, seconds) {
  const untilDate = Math.floor(Date.now() / 1000) + seconds;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/restrictChatMember`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, user_id: userId, until_date: untilDate, permissions: { can_send_messages: false } })
  });
}

async function unmuteUser(env, chatId, userId) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/restrictChatMember`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, user_id: userId, permissions: { can_send_messages: true, can_send_media_messages: true, can_send_other_messages: true } })
  });
}

async function banUser(env, chatId, userId) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/banChatMember`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, user_id: userId })
  });
}

// ---------- Telegram helper ----------

async function sendMessage(env, chatId, text) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  });
}

