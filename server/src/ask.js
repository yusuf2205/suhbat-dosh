// "Ask": a question in plain words, answered with the passages of the person's own chats that fit it best — no text is written by a model.
// Two searches run side by side and are merged: by the words (the question is cut into its meaningful words) and by meaning (the vectors).
// Only chats the person is a member of are searched (the same rules as the ordinary search), each answer is a link to the original message.
import express from 'express';
import { q } from './db.js';
import { HttpError, rateLimit, str } from './util.js';
import { getUser, messageOut, publicUser } from './service.js';
import { searchMessages } from './search.js';
import { embedderAvailable, rankByMeaning } from './semantic.js';

export const ask = express.Router();

// words that mean nothing for a search (ru / uz / en); the rest of a question is what is looked for
const STOP = new Set(('нет что где когда кто как какой какая какие какое каком почему зачем сколько есть было были была будет этот эта это эти того тому для или при над под про без меня тебя нас вас мне мне нам вам его ее их они она оно мой моя мои наш наша наши там тут здесь тоже еще уже можно нужно говорил говорила говорили писал писала сказал сказала ' +
  'nima qanday qachon kim qayerda qaysi nega nechta bor edi bilan uchun yoki haqida menga senga bizga ' +
  'what when where who how which why does did the and for with about was were that this from have has').split(' '));

export function contentWords(text) {
  const seen = new Set();
  for (const w of String(text).toLowerCase().replace(/ё/g, 'е').split(/[^\p{L}\p{N}]+/u)) {
    if ([...w].length >= 3 && !STOP.has(w)) seen.add(w);
  }
  return [...seen].slice(0, 6);
}

const RRF = 60;   // reciprocal rank fusion: a place in either list counts 1 / (RRF + place)

/** The best passages for a question: [{ message, chat_title, chat_type, sender_name, via: ['words'|'meaning'], score }] */
export async function answerSources(userId, question, limit = 10) {
  const words = contentWords(question);
  // by the words: the messages that hold the most of them (the newest first among equals)
  const hits = new Map();   // id -> { row, n }
  for (const w of words) {
    for (const row of searchMessages(userId, { term: w, limit: 40 })) {
      const e = hits.get(row.id) || { row, n: 0 };
      e.n += 1;
      hits.set(row.id, e);
    }
  }
  const byWords = [...hits.values()].sort((a, b) => b.n - a.n || b.row.created_at - a.row.created_at).slice(0, 30);
  // the more of the question's words a message holds, the better; one word out of four is not an answer
  const need = words.length >= 4 ? 2 : 1;
  const wordList = byWords.filter((e) => e.n >= need);

  // by meaning (when the model of meaning is running)
  let meaning = [];
  let semantic = false;
  if (await embedderAvailable()) {
    try {
      const { ranked } = await rankByMeaning(question, { userId, limit: 30 });
      const best = ranked[0]?.score || 0;
      meaning = ranked.filter((x) => x.score >= Math.max(0.78, best - 0.08));
      semantic = true;
    } catch { /* words only */ }
  }

  const scores = new Map();
  const via = new Map();
  const add = (id, rank, how) => {
    scores.set(id, (scores.get(id) || 0) + 1 / (RRF + rank));
    via.set(id, [...(via.get(id) || []), how]);
  };
  wordList.forEach((e, i) => add(e.row.id, i + 1, 'words'));
  meaning.forEach((x, i) => add(x.id, i + 1, 'meaning'));
  const top = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id);

  const out = [];
  for (const id of top) {
    const r = q.get(
      `SELECT m.*, c.type AS chat_type, c.title AS chat_title FROM messages m
       JOIN members mb ON mb.chat_id = m.chat_id AND mb.user_id = ? AND mb.banned = 0
       JOIN chats c ON c.id = m.chat_id
       WHERE m.id = ? AND m.id > MAX(mb.cleared_before, 0) AND c.e2e = 0`, userId, id);
    if (!r) continue;   // not readable by this person after all: never shown
    let chatTitle = r.chat_title;
    if (r.chat_type === 'direct') {
      const peer = q.get('SELECT u.* FROM members mm JOIN users u ON u.id = mm.user_id WHERE mm.chat_id = ? AND mm.user_id != ?', r.chat_id, userId) || getUser(userId);
      chatTitle = peer?.name || '';
    }
    const sender = r.sender_id ? publicUser(getUser(r.sender_id), userId) : null;
    out.push({ message: messageOut(r), chat_type: r.chat_type, chat_title: chatTitle, sender_name: sender?.name || '', via: via.get(id), score: Math.round((scores.get(id) || 0) * 10000) / 10000 });
  }
  return { sources: out, words, semantic };
}

ask.get('/ask', async (req, res) => {
  if (!rateLimit(`ask:${req.user.id}`, 20, 60_000)) throw new HttpError(429, 'slow_down');
  const question = str(String(req.query.q ?? ''), 'q', { min: 3, max: 300 });
  const r = await answerSources(req.user.id, question);
  res.json({ ...r, question });
});
