"""Bridge between Telegram accounts and Suhbat-dosh. One session per Suhbat-dosh user whom the administrator has allowed.

Safety rules built into this service:
  * it listens only inside the Docker network and every request needs the shared secret (BRIDGE_TOKEN);
  * Telegram sessions are stored encrypted (AES-256-GCM, key TGBRIDGE_KEY from the environment, never in the database);
  * personal (one-to-one) chats are mirrored by default; groups and channels only when chosen;
  * a chat is read-only unless two-way was switched on for it;
  * Telegram's own service chat (login codes) and bots are never mirrored (Saved Messages are);
  * message texts are never written to the log;
  * /logout ends the session on Telegram's side too and deletes every file kept for that account.

Set TGBRIDGE_MOCK=1 to run without Telegram (used by the tests): fake accounts and fake chats.
"""
import asyncio
import base64
import hmac
import json
import os
import re
import tempfile
import time
from collections import deque
from datetime import datetime, timezone

from aiohttp import ClientSession, ClientTimeout, web
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

DATA = os.environ.get("DATA_DIR", "/data")
PORT = int(os.environ.get("PORT", "9200"))
TOKEN = os.environ.get("BRIDGE_TOKEN", "")
SERVER = os.environ.get("SERVER_URL", "http://suhbat:3000").rstrip("/")
API_ID = int(os.environ.get("TG_API_ID", "0") or 0)
API_HASH = os.environ.get("TG_API_HASH", "")
MOCK = os.environ.get("TGBRIDGE_MOCK") == "1"
BACKFILL_MESSAGES = int(os.environ.get("BACKFILL_MESSAGES", "0"))   # 0: the whole history of every chat
CHANNEL_HISTORY = int(os.environ.get("CHANNEL_HISTORY", "150"))   # channels are not copied whole: only this many of the latest posts
BACKFILL_DIALOGS = int(os.environ.get("BACKFILL_DIALOGS", "0")) or None   # 0: every chat of the account
TELEGRAM_SERVICE = 777000
HEAVY = asyncio.Semaphore(int(os.environ.get("BRIDGE_HEAVY_JOBS", "4")))   # history copies and light passes running at once
RECENT_DAYS = 3        # the light pass looks only at chats with something new in the last days
# media: photos, voice messages, videos (BRIDGE_VIDEO=0 switches them off), music and files are copied
MEDIA_MAX = int(os.environ.get("BRIDGE_MEDIA_MAX_MB", "25")) * 1024 * 1024
VIDEO_ON = os.environ.get("BRIDGE_VIDEO") != "0"
VIDEO_MAX = int(os.environ.get("BRIDGE_VIDEO_MAX_MB", "500")) * 1024 * 1024
FILE_MAX = int(os.environ.get("BRIDGE_FILE_MAX_MB", "100")) * 1024 * 1024
BACKFILL_MEDIA = os.environ.get("BACKFILL_MEDIA") == "1"   # also download the pictures while the first copy of the history runs (heavy)
# the files of messages that are only a mark such as "[Фото]" (old history, uploads that failed) are fetched later, a few at a time, newest first
UPGRADE_ON = os.environ.get("BRIDGE_UPGRADE") != "0"
UPGRADE_DELAY = float(os.environ.get("UPGRADE_DELAY", "60"))
UPGRADE_IDLE = float(os.environ.get("UPGRADE_IDLE", "600"))


def log(*a):
    # never put message text or names here
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def _key():
    raw = os.environ.get("TGBRIDGE_KEY", "")
    key = base64.b64decode(raw) if raw else b""
    if len(key) != 32:
        raise SystemExit("TGBRIDGE_KEY must be 32 random bytes in base64 (openssl rand -base64 32)")
    return key


def seal(text: str) -> bytes:
    nonce = os.urandom(12)
    return b"S1" + nonce + AESGCM(_key()).encrypt(nonce, text.encode(), b"tgbridge")


def unseal(blob: bytes) -> str:
    if blob[:2] != b"S1":
        raise ValueError("bad session file")
    return AESGCM(_key()).decrypt(blob[2:14], blob[14:], b"tgbridge").decode()


def write_secret(path: str, data: bytes):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


# ---------------------------------------------------------------- one Telegram account
class FakeMsg:
    """A Telegram message with a file, as the upgrade pass sees it (tests only)."""

    def __init__(self, kind, size, name, caption=""):
        from types import SimpleNamespace
        self.kind = kind
        self.message = caption
        self.out = False
        self.reply_to = None
        self.date = datetime.now(timezone.utc)
        self.file = SimpleNamespace(size=size, name=name, width=None, height=None, duration=None)
        for attr in ("sticker", "voice", "video_note", "gif", "photo", "video", "audio", "poll", "geo", "contact", "document", "grouped_id"):
            setattr(self, attr, None)
        if kind == "image":
            self.photo = True
        elif kind == "voice":
            self.voice = True
        elif kind == "video":
            self.video = True
            self.document = True
        elif kind == "audio":
            self.audio = True
            self.document = True
        elif kind == "sticker":
            self.sticker = True
            self.document = True
            self.file.mime_type = "image/webp"
        elif kind == "gif":
            self.gif = True
            self.document = True
        else:
            self.document = True

    async def download_media(self, file=None, thumb=None):
        with open(file, "wb") as f:
            f.write(TINY[self.kind])
        return file


class MockClient:
    """A stand-in for Telethon so the whole path can be tested without an account."""

    def __init__(self):
        self.authorized = False
        self.n = 1000
        self.tg = {}   # (chat, message id) -> FakeMsg: messages whose file can still be fetched
        self.hidden = set()   # chats this account cannot open by their id (an old chat that is not among its dialogs)

    async def connect(self):
        pass

    async def is_user_authorized(self):
        return self.authorized

    async def sign_in(self, password=None, **_kw):
        if password != "mockpass":
            raise type("PasswordHashInvalidError", (Exception,), {})()
        self.authorized = True

    async def dialogs(self):
        return [{"id": -1001, "title": "Семья (мок)", "type": "group", "unread": 2},
                {"id": 777, "title": "Дилшод (мок)", "type": "user", "unread": 0},
                {"id": 778, "title": "Мадина (мок)", "type": "user", "unread": 1},
                {"id": -1002, "title": "Новости (мок)", "type": "channel", "unread": 5}]

    async def history(self, chat_id, limit):
        base = int(time.time() * 1000) - 86400_000
        return [{"tg_msg": 1 + i, "author": "Дилшод (мок)", "out": i % 2 == 1, "text": f"старое сообщение {i + 1}", "ts": base + i * 60_000} for i in range(3)]

    async def get_messages(self, chat, ids=None):
        if chat is None:   # by the numbers of the messages only, like Telegram does for private chats
            return [next((v for (_c, i2), v in self.tg.items() if i2 == i), None) for i in ids]
        if int(chat) in self.hidden:
            raise ValueError("Could not find the input entity")
        return [self.tg.get((int(chat), i)) for i in ids]

    async def get_dialogs(self, limit=None):
        return []

    async def send(self, chat_id, text, reply_to=None, topic=None):
        self.n += 1
        self.last_send = {"chat": chat_id, "text": text, "reply_to": reply_to, "topic": topic}
        return self.n

    async def send_file_bytes(self, chat_id, data, name, kind, caption, reply_to=None, duration=0):
        self.n += 1
        self.last_file = {"chat": chat_id, "kind": kind, "name": name, "size": len(data), "caption": caption}
        return self.n

    async def edit(self, chat_id, msg_id, text):
        self.edited = getattr(self, "edited", []) + [[str(chat_id), int(msg_id), text]]

    async def delete_chat(self, chat_id):
        self.deleted_chats = getattr(self, "deleted_chats", []) + [str(chat_id)]

    async def delete(self, chat_id, ids):
        self.deleted = getattr(self, "deleted", []) + [[str(chat_id), list(ids)]]

    async def log_out(self):
        self.authorized = False

    def is_connected(self):
        return True


def telethon_client(session_str=""):
    from telethon import TelegramClient
    from telethon.sessions import StringSession
    return TelegramClient(StringSession(session_str), API_ID, API_HASH, device_model="Suhbat-dosh bridge", app_version="1.0", lang_code="ru")


def title_of(u):
    """The name of a chat: Telegram's Saved Messages are the person's own chat with themselves."""
    return "Избранное" if getattr(u, "is_self", False) else display_name(u)


def display_name(u):
    if u is None:
        return ""
    return " ".join(x for x in [getattr(u, "first_name", "") or "", getattr(u, "last_name", "") or ""] if x).strip() or getattr(u, "title", "") or getattr(u, "username", "") or ""


def fwd_fields(msg) -> dict:
    """Who a forwarded message came from (the name Telegram shows: the person, the channel, or the hidden name), or nothing."""
    fw = getattr(msg, "forward", None)
    if fw is None:
        return {}
    try:
        name = display_name(getattr(fw, "sender", None)) or display_name(getattr(fw, "chat", None)) or (getattr(fw, "from_name", "") or "")
    except Exception:
        name = ""
    return {"fwd": (name or "скрытый автор")[:80]}


KINDS = {"photo": "[Фото]", "video": "[Видео]", "voice": "[Голосовое сообщение]", "audio": "[Аудио]", "video_note": "[Видеосообщение]",
         "sticker": "[Стикер]", "gif": "[GIF]", "document": "[Файл]", "poll": "[Опрос]", "geo": "[Геопозиция]", "contact": "[Контакт]"}


def describe(msg) -> str:
    text = (getattr(msg, "message", "") or "").strip()
    kind = ""
    for attr in ("sticker", "voice", "video_note", "gif", "photo", "video", "audio", "poll", "geo", "contact", "document"):
        if getattr(msg, attr, None):
            kind = KINDS[attr]
            break
    if kind and getattr(msg, "sticker", None):
        alt = getattr(getattr(msg, "file", None), "emoji", "") or ""
        kind = f"{kind} {alt}".strip()
    return f"{kind} {text}".strip() if kind else text


class Acct:
    def __init__(self, uid: str):
        self.uid = uid
        self.client = None
        self.login = None          # { qr, task, status, url, started }
        self.me = None             # { name, username }
        self.pending = False       # a saved session that could not be connected yet and is being tried again
        self.auto_private = True   # mirror every one-to-one chat
        self.chats = {}            # tg chat id (str) -> { two_way: bool }
        self.sent = deque(maxlen=500)   # ids this service sent itself (their echo is not forwarded back)
        self.sent_edit = set()
        self.backfill = {"state": "idle", "done": 0, "total": 0}
        self.bf_task = None
        self.up_task = None        # fetches the files of messages that were copied as a mark
        self.up_fail = {}          # message -> how many times Telegram refused its file
        self.up_done = 0
        self.up_nochat = set()     # chats whose messages could not be fetched (the library does not know them)
        self.last_sync = 0.0
        self.last_ok = time.time()   # the last moment the connection was seen alive: what came after it may have been missed
        self.resync_task = None      # the catch-up asked for by the daily check
        self.prof_at = {}          # chat -> when its name / @username / phone / photo were last sent
        self.topics = {}           # chat -> { "at": when the list was fetched, "map": topic id -> (title, color) } (groups with topics)
        self.synced = False        # the first complete copy of the personal chats has finished
        self.deep = False          # the copy of the WHOLE history (all chats, picked groups and channels too) has finished

    @property
    def session_file(self):
        return os.path.join(DATA, f"session-{self.uid}.bin")

    @property
    def list_file(self):
        return os.path.join(DATA, f"chats-{self.uid}.json")

    def load_list(self):
        try:
            with open(self.list_file, encoding="utf-8") as f:
                d = json.load(f)
            self.auto_private = bool(d.get("auto_private", True))
            self.synced = bool(d.get("synced", False))
            self.deep = bool(d.get("deep", False))
            self.chats = {str(k): v for k, v in d.get("chats", {}).items()}
        except Exception:
            pass

    def save_list(self):
        write_secret(self.list_file, json.dumps({"auto_private": self.auto_private, "chats": self.chats, "synced": self.synced, "deep": self.deep}).encode())

    async def persist_session(self):
        write_secret(self.session_file, seal("mock" if MOCK else self.client.session.save()))

    async def wipe(self):
        if self.bf_task:
            self.bf_task.cancel()
        if self.up_task:
            self.up_task.cancel()
        for p in (self.session_file, self.list_file, self.session_file + ".tmp", self.list_file + ".tmp"):
            try:
                os.remove(p)
            except FileNotFoundError:
                pass
        self.me = None
        self.chats = {}
        self.client = None
        self.login = None


ACCTS: dict = {}


def acct(uid) -> Acct:
    uid = str(uid)
    if not re.fullmatch(r"\d{1,12}", uid):
        raise web.HTTPBadRequest(text=json.dumps({"error": "invalid_input"}), content_type="application/json")
    if uid not in ACCTS:
        ACCTS[uid] = Acct(uid)
    return ACCTS[uid]


# ---------------------------------------------------------------- to the server
_HTTP = None
RETRY: deque = deque(maxlen=20000)   # messages the server could not take yet (it was restarting)
LOCKS: dict = {}


def _http():
    """One keep-alive connection pool for everything: no new connection (and no handshake) per message."""
    global _HTTP
    if _HTTP is None or _HTTP.closed:
        from aiohttp import TCPConnector
        _HTTP = ClientSession(timeout=ClientTimeout(total=15), connector=TCPConnector(limit=100, keepalive_timeout=60))
    return _HTTP


def chat_lock(uid, key):
    """Messages of one chat reach the server in the order they came; different chats and different people never wait for each other."""
    if len(LOCKS) > 20000:
        for k in [k for k, v in LOCKS.items() if not v.locked()][:10000]:
            LOCKS.pop(k, None)
    return LOCKS.setdefault((str(uid), str(key)), asyncio.Lock())


async def post_in(payload) -> bool:
    try:
        async with _http().post(f"{SERVER}/api/bridge/in", json=payload, headers={"Authorization": f"Bearer {TOKEN}"}) as r:
            return r.status < 500
    except Exception:
        return False


async def to_server(payload, locked=False):
    """Hand one message to Suhbat-dosh at once. If the server is not reachable the message waits in a queue and is sent again within seconds."""
    if locked:
        ok = await post_in(payload)
    else:
        async with chat_lock(payload.get("owner"), payload.get("tg_chat", "")):
            ok = await post_in(payload)
    if not ok:
        RETRY.append(payload)


async def flush_outbox():
    while RETRY:
        if not await post_in(RETRY[0]):
            return
        RETRY.popleft()


async def retry_loop():
    while True:
        await asyncio.sleep(5)
        if RETRY:
            await flush_outbox()


def private_ok(entity_id: int, entity) -> bool:
    """One-to-one chats, Saved Messages included: not bots, not Telegram's own service chat (it carries login codes)."""
    if entity_id == TELEGRAM_SERVICE:
        return False
    return not getattr(entity, "bot", False)


def media_kind(msg):
    """Which kind of file this message carries and we are willing to copy: image, voice, video, audio, file; None for the rest (polls ...)."""
    if getattr(msg, "voice", None):
        return "voice"
    if getattr(msg, "photo", None):
        return "image"
    if getattr(msg, "sticker", None):
        # a still sticker is a webp picture, a video sticker a webm, an animated one (tgs) cannot be drawn here: its preview picture is taken
        return "video" if (getattr(getattr(msg, "file", None), "mime_type", "") or "") == "video/webm" else "image"
    if getattr(msg, "gif", None):
        return "video"   # a GIF in Telegram is a short silent mp4
    if getattr(msg, "video", None) or getattr(msg, "video_note", None):
        return "video" if VIDEO_ON else None
    if getattr(msg, "audio", None):
        return "audio"
    if getattr(msg, "document", None):
        return "file"
    return None


def thumb_only(msg) -> bool:
    """An animated sticker (tgs) is not a picture a browser can show: only its preview picture is copied."""
    return bool(getattr(msg, "sticker", None)) and (getattr(getattr(msg, "file", None), "mime_type", "") or "") == "application/x-tgsticker"


def geo_of(msg):
    """[lat, lng] of a place (or live location, or venue) sent in Telegram, else None."""
    g = getattr(msg, "geo", None)
    lat, lng = getattr(g, "lat", None), getattr(g, "long", None)
    try:
        return [round(float(lat), 6), round(float(lng), 6)] if lat is not None and lng is not None else None
    except (TypeError, ValueError):
        return None


def media_limit(kind: str) -> int:
    return VIDEO_MAX if kind == "video" else FILE_MAX if kind in ("file", "audio") else MEDIA_MAX


MEDIA_SEM = asyncio.Semaphore(2)   # big downloads at once (the temporary files live in memory)
SMALL_SEM = asyncio.Semaphore(int(os.environ.get("BRIDGE_SMALL_JOBS", "8")))   # photos, voice messages and small files: never wait behind a film that takes an hour
UPGRADE_PAR = int(os.environ.get("BRIDGE_UPGRADE_PAR", "4"))   # files of one account fetched at once while the missing media is filled in
SMALL_FILE = 20 * 1024 * 1024


async def upload_media_r(a: Acct, msg, kind: str, meta: dict) -> str:
    """Download the file of a message and hand it to Suhbat-dosh. "ok", or why not: "retry" (the server was not reachable), "full" (its disk is nearly full),
    "dl_fail" (Telegram would not give the file), "skip:<reason>" (never going to work: too big, a blocked type)."""
    f = getattr(msg, "file", None)
    size = getattr(f, "size", 0) or 0
    if size > media_limit(kind):
        return "skip:too_big"
    async with (SMALL_SEM if size <= SMALL_FILE else MEDIA_SEM):
        fd, path = tempfile.mkstemp(prefix="tgm-", suffix=".bin")
        os.close(fd)
        got = None
        try:
            try:
                got = await (msg.download_media(file=path, thumb=-1) if thumb_only(msg) else msg.download_media(file=path))
            except Exception as e:
                log("media download failed:", type(e).__name__)
                return "dl_fail"
            src = got if isinstance(got, str) and os.path.exists(got) else path
            if not os.path.getsize(src):
                return "skip:empty"
            params = {**meta, "tg_kind": "sticker" if getattr(msg, "sticker", None) else "gif" if getattr(msg, "gif", None) else "", "name": getattr(f, "name", "") or "", "w": getattr(f, "width", None) or "", "h": getattr(f, "height", None) or "", "duration": getattr(f, "duration", None) or ""}
            res = "retry"
            for wait in (0, 3, 10):   # the server may be restarting: a few quick tries, the upgrade pass keeps trying later
                if wait:
                    await asyncio.sleep(wait)
                res = await post_media_r(a, kind, src, params)
                if res != "retry":
                    break
            return res
        finally:
            for p in {path, got}:
                if isinstance(p, str):
                    try:
                        os.remove(p)
                    except OSError:
                        pass


async def upload_media(a: Acct, msg, kind: str, meta: dict) -> bool:
    """False means: send the text placeholder instead (the file is fetched later if it can be)."""
    return await upload_media_r(a, msg, kind, meta) == "ok"


def presence_of(entity):
    """Whether a Telegram user is online, or when they were last seen (as much as their privacy lets us know)."""
    st = getattr(entity, "status", None)
    n = type(st).__name__ if st is not None else ""
    ms = lambda d: int(d.timestamp() * 1000)
    if n == "UserStatusOnline":
        return {"online": True, "until": ms(st.expires)}
    if n == "UserStatusOffline":
        return {"online": False, "seen": ms(st.was_online)}
    return {"UserStatusRecently": {"approx": "recently"}, "UserStatusLastWeek": {"approx": "week"}, "UserStatusLastMonth": {"approx": "month"}}.get(n)


PROFILE_EVERY = 6 * 3600


async def sync_profile(a: Acct, entity, key: str, kind: str, force: bool = False):
    """The name, @username, phone and profile photo of the other side of a chat, so the copy looks like the contact in Telegram.
    Sent at most every few hours per chat; the photo only when Telegram's photo id differs from the one the server already holds."""
    if MOCK or entity is None or not a.me:
        return False
    if not force and time.time() - a.prof_at.get(key, 0) < PROFILE_EVERY:
        return False
    a.prof_at[key] = time.time()
    try:
        photo = getattr(entity, "photo", None)
        photo_id = str(getattr(photo, "photo_id", "") or "")
        pr = presence_of(entity)
        if pr:
            await to_server({"owner": a.uid, "presence": True, "tg_chat": key, **pr})
        await to_server({
            "owner": a.uid, "tg_chat": key, "kind": kind, "profile": True, "title": title_of(entity) or "",
            "username": getattr(entity, "username", "") or "", "phone": getattr(entity, "phone", "") or "", "photo_id": photo_id,
            "me_phone": (a.me or {}).get("phone", ""),   # the number of the account itself: the console shows both sides of the chat
        })
        if photo_id and a.chats.get(key, {}).get("photo") != photo_id:
            data = await a.client.download_profile_photo(entity, file=bytes)
            if data:
                params = {"owner": a.uid, "tg_chat": key, "photo_id": photo_id}
                async with _http().post(f"{SERVER}/api/bridge/photo", params=params, data=data, timeout=ClientTimeout(total=60),
                                        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/octet-stream"}) as r:
                    if r.status < 300 and key in a.chats:
                        a.chats[key]["photo"] = photo_id
        return True
    except asyncio.CancelledError:
        raise
    except Exception as e:
        log("profile sync skipped:", type(e).__name__)
        return False


async def post_media_r(a: Acct, kind: str, src, meta: dict) -> str:
    """src: the bytes, or the path of a file (streamed, never read into memory at once)."""
    params = {"owner": a.uid, "kind": kind, **{k: ("1" if v is True else "" if v is None or v is False else str(v)) for k, v in meta.items()}}
    # the details travel in the address and a server refuses a long one (431): a very long caption is cut so that the file itself still comes
    from urllib.parse import urlencode
    cap = params.get("caption", "")
    while cap and len(urlencode(params)) > 7000:
        cap = cap[: max(0, int(len(cap) * 0.7) - 1)]
        params["caption"] = cap
    f = None
    try:
        if isinstance(src, (bytes, bytearray)):
            if not src:
                return "skip:empty"
            data = src
        else:
            f = open(src, "rb")
            data = f
        async with _http().post(f"{SERVER}/api/bridge/media", params=params, data=data, timeout=ClientTimeout(total=1800),
                                headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/octet-stream"}) as r:
            if r.status < 300:
                return "ok"
            if r.status == 507:
                return "full"
            if r.status in (400, 413, 415):
                return "skip:" + {400: "bad", 413: "too_big", 415: "type"}[r.status]
            log("media upload refused: status", r.status, "kind", kind)
            return "retry"
    except Exception as e:
        log("media upload failed:", type(e).__name__)
        return "retry"
    finally:
        if f:
            f.close()


async def post_media(a: Acct, kind: str, data, meta: dict) -> bool:
    return await post_media_r(a, kind, data, meta) == "ok"


# ---------------------------------------------------------------- files of messages that were copied as a mark
def upgrade_kinds() -> str:
    return "geo,photo,voice,file,audio,sticker,gif" + (",video" if VIDEO_ON else "")


async def pending_media(a: Acct, limit=40):
    try:
        async with _http().get(f"{SERVER}/api/bridge/pending", params={"owner": a.uid, "kinds": upgrade_kinds(), "limit": limit, "skip_chats": ",".join(sorted(a.up_nochat))}, timeout=ClientTimeout(total=30),
                               headers={"Authorization": f"Bearer {TOKEN}"}) as r:
            return await r.json() if r.status == 200 else None
    except Exception:
        return None


async def skip_media(a: Acct, ids, reason: str):
    if not ids:
        return
    try:
        async with _http().post(f"{SERVER}/api/bridge/media-skip", json={"owner": a.uid, "ids": ids, "reason": reason}, timeout=ClientTimeout(total=30),
                                headers={"Authorization": f"Bearer {TOKEN}"}) as r:
            await r.read()
    except Exception:
        pass


def peer_key(m):
    """The number of the chat a message belongs to, in the form the bridge keeps it."""
    if MOCK:
        return getattr(m, "mock_peer", None)
    from telethon import utils
    return utils.get_peer_id(m.peer_id)


async def peerless_messages(a: Acct, chat: str, ids):
    """A private chat or a small group that is not among the known dialogs cannot be opened by its id, but its messages can still be read by
    their numbers (they are numbered for the whole account, not per chat), as long as they really come from that chat. None: this cannot be done
    (a channel or a big group needs its own key, and what does not match is not touched)."""
    if str(chat).startswith("-100"):
        return None
    try:
        got = await a.client.get_messages(None, ids=ids)
    except Exception as e:
        log("media upgrade: by number failed:", type(e).__name__)
        return None
    want = int(chat)
    out = []
    for m in got:
        if m is None:
            out.append(None)
            continue
        try:
            same = peer_key(m) == want
        except Exception:
            same = False
        if not same:
            return None
        out.append(m)
    return out if any(m is not None for m in out) else None


async def upgrade_round(a: Acct) -> str:
    """One batch. "ok": there may be more; "idle": nothing is waiting; "down": the server cannot be reached; "full": its disk is nearly full."""
    p = await pending_media(a)
    if p is None:
        return "down"
    items = p.get("items") or []
    if not items:
        return "idle"
    by_chat = {}
    for it in items:
        by_chat.setdefault(it["tg_chat"], []).append(it)
    skips = {}
    done = 0
    for chat, its in by_chat.items():
        try:
            msgs = await asyncio.wait_for(a.client.get_messages(int(chat), ids=[i["tg_msg"] for i in its]), 120)
        except asyncio.TimeoutError:
            log("media upgrade: account", a.uid, "chat", chat, "did not answer in 120 s")
            continue
        except ValueError:   # a chat this account cannot open by its id (an old chat that is not among its dialogs)
            msgs = await peerless_messages(a, chat, [i["tg_msg"] for i in its])
            if msgs is None:   # really out of reach: not asked about again until the next start
                a.up_nochat.add(chat)
                log("media upgrade: chat", chat, "cannot be read by account", a.uid)
                continue
        except Exception as e:
            log("media upgrade: a chat could not be read:", type(e).__name__)
            await asyncio.sleep(5)
            continue
        # several files at once (the small ones first: a big video of the same account must not hold its photos back)
        size_of = lambda m: (getattr(getattr(m, "file", None), "size", 0) or 0) if m is not None else 0
        par = asyncio.Semaphore(UPGRADE_PAR)

        async def one(it, m):
            if m is None:
                return it, "gone", None
            g = geo_of(m)
            if g:   # a place: it becomes a location message in the same spot
                ok = await post_in({"owner": a.uid, "tg_chat": chat, "kind": "user", "tg_msg": it["tg_msg"], "author": "", "out": bool(getattr(m, "out", False)),
                                    "text": "", "geo": g, "upgrade": True, "backfill": True, "ts": int(m.date.timestamp() * 1000), **album_fields(m), **fwd_fields(m)})
                return it, "geo", ok
            mk = media_kind(m)
            if not mk:
                return it, "nomedia", None
            async with par:
                res = await upload_media_r(a, m, mk, {
                    "tg_chat": chat, "chat_kind": "user", "backfill": True, "upgrade": True, "tg_msg": it["tg_msg"], "author": "", "out": bool(getattr(m, "out", False)),
                    "caption": (getattr(m, "message", "") or "")[:4000], "ts": int(m.date.timestamp() * 1000), "reply_to": reply_id(m), **album_fields(m), **fwd_fields(m),
                })
            return it, "media", res

        if not any(m is not None for m in msgs):
            log("media upgrade: account", a.uid, "chat", chat, "- none of", len(its), "messages found")
        results = await asyncio.gather(*[one(it, m) for it, m in sorted(zip(its, msgs), key=lambda p: size_of(p[1]))], return_exceptions=True)
        stop = None
        for r in results:
            if isinstance(r, BaseException):
                await flush_skips(a, skips)
                raise r
            it, how, res = r
            if how == "gone":
                skips.setdefault("gone", []).append(it["id"])
            elif how == "nomedia":
                skips.setdefault("nomedia", []).append(it["id"])
            elif how == "geo":
                if res:
                    done += 1
                else:
                    log("media upgrade: account", a.uid, "chat", chat, "- the place was not taken, round stops")
                    stop = stop or "down"
            elif res == "ok":
                done += 1
                a.up_fail.pop(it["id"], None)
            elif res.startswith("skip:"):
                skips.setdefault(res[5:], []).append(it["id"])
            elif res == "full":
                stop = "full"
            elif res == "retry":
                if stop is None:
                    log("media upgrade: account", a.uid, "chat", chat, "message", it["tg_msg"], "- the server did not take the file, round stops")
                stop = stop or "down"
            else:   # Telegram would not give this file: three tries, then it is left as a mark
                a.up_fail[it["id"]] = a.up_fail.get(it["id"], 0) + 1
                if a.up_fail[it["id"]] >= 3:
                    skips.setdefault("download", []).append(it["id"])
                    a.up_fail.pop(it["id"], None)
        if stop:
            await flush_skips(a, skips)
            a.up_done += done
            return stop
        await asyncio.sleep(0.2)   # be gentle with Telegram and the NAS
    await flush_skips(a, skips)
    a.up_done += done
    if done:
        log("media upgrade: files added for account", a.uid, "-", a.up_done, "so far,", max(0, int(p.get("left", 0)) - done), "to go")
    return "ok"


async def flush_skips(a: Acct, skips: dict):
    for reason, ids in skips.items():
        await skip_media(a, ids, reason)
    skips.clear()


async def warm_dialogs(a: Acct):
    """The account's chats become known to the library again after a restart (a chat it does not know cannot be opened by its id)."""
    log("media upgrade: account", a.uid, "reads its dialogs")
    try:
        count = 0
        async for _d in a.client.iter_dialogs(limit=BACKFILL_DIALOGS):
            count += 1
            if count % 200 == 0:
                log("media upgrade: account", a.uid, "dialogs so far", count)
        log("media upgrade: account", a.uid, "dialogs read:", count)
    except Exception as e:
        log("media upgrade: account", a.uid, "dialogs not read:", repr(e)[:100])


async def upgrade_loop(a: Acct):
    await asyncio.sleep(UPGRADE_DELAY)
    warm = False
    rounds = 0
    while a.client is not None and a.me:
        if a.backfill["state"] in ("running", "queued"):
            await asyncio.sleep(30)
            continue
        try:
            if not warm:
                warm = True
                asyncio.create_task(warm_dialogs(a))   # in the background: for an account with very many chats it takes long, and the files must not wait for it
            t0 = time.time()
            res = await upgrade_round(a)
            rounds += 1
            if rounds <= 3 or rounds % 50 == 0 or time.time() - t0 > 60:
                log("media upgrade: account", a.uid, "round", rounds, "->", res, "in", round(time.time() - t0, 1), "s, added so far", a.up_done)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log("media upgrade failed:", repr(e)[:100])
            res = "down"
        await asyncio.sleep({"ok": 2, "idle": UPGRADE_IDLE, "down": 60, "full": 3600}.get(res, 60))


def start_upgrade(a: Acct):
    if UPGRADE_ON and (a.up_task is None or a.up_task.done()):
        a.up_task = asyncio.create_task(upgrade_loop(a))


def may_answer(a: Acct, chat: str) -> bool:
    """May a message be written to this chat from here? A listed chat follows its own switch; a personal chat that is not listed yet
    (it has just appeared) may be answered by default while the personal chats are copied. The server has already checked its own switch."""
    rule = a.chats.get(chat)
    if rule is not None:
        return bool(rule.get("two_way"))
    try:
        return a.auto_private and int(chat) > 0   # personal chats have positive ids, groups and channels negative ones
    except ValueError:
        return False


def is_mirrored(a: Acct, key: str, kind: str) -> bool:
    """Is this Telegram chat one that is copied (chosen, or personal while the default is on)?"""
    return key in a.chats or (a.auto_private and kind == "user")


def attach_handlers(a: Acct):
    from telethon import events, utils

    @a.client.on(events.MessageEdited())
    async def on_edit(event):
        try:
            key = str(utils.get_peer_id(event.message.peer_id))
            kind = "user" if event.is_private else "channel" if event.is_channel and not event.is_group else "group"
            if not is_mirrored(a, key, kind) or event.message.id in a.sent_edit:
                return
            text = describe(event.message)
            if text:
                await to_server({"owner": a.uid, "edit": True, "tg_chat": key, "tg_msg": event.message.id, "text": text[:4000],
                                 "ts": int((event.message.edit_date or event.message.date).timestamp() * 1000)})
        except Exception as e:
            log("edit skipped:", type(e).__name__)

    @a.client.on(events.MessageDeleted())
    async def on_delete(event):
        try:
            # for personal chats Telegram does not say which chat: the server finds the messages by their number
            key = str(utils.get_peer_id(event.chat_id)) if getattr(event, "chat_id", None) else ""
            await to_server({"owner": a.uid, "deleted": True, "tg_chat": key, "ids": list(event.deleted_ids or [])[:500]})
        except Exception as e:
            log("delete skipped:", type(e).__name__)

    @a.client.on(events.MessageRead(inbox=True))
    async def on_read(event):
        try:
            key = str(event.chat_id) if getattr(event, "chat_id", None) else ""
            if key and is_mirrored(a, key, "user" if event.is_private else "group"):
                await to_server({"owner": a.uid, "read": True, "tg_chat": key, "max_id": event.max_id})
        except Exception as e:
            log("read skipped:", type(e).__name__)

    @a.client.on(events.MessageRead(inbox=False))
    async def on_read_out(event):
        """The other person read what was sent to them: shown here as the two ticks."""
        try:
            key = str(event.chat_id) if getattr(event, "chat_id", None) else ""
            if key and is_mirrored(a, key, "user" if event.is_private else "group"):
                await to_server({"owner": a.uid, "read_out": True, "tg_chat": key, "max_id": event.max_id})
        except Exception as e:
            log("read (out) skipped:", type(e).__name__)

    @a.client.on(events.UserUpdate())
    async def on_user(event):
        """A contact came online or went away in Telegram."""
        try:
            key = str(event.user_id)
            if key not in a.chats and not (a.auto_private and event.is_private):
                return
            ms = lambda d: int(d.timestamp() * 1000)
            if event.online and getattr(event, "until", None):
                body = {"online": True, "until": ms(event.until)}
            elif event.online:
                body = {"online": True}
            elif getattr(event, "last_seen", None):
                body = {"online": False, "seen": ms(event.last_seen)}
            elif getattr(event, "recently", False):
                body = {"approx": "recently"}
            elif getattr(event, "within_weeks", False):
                body = {"approx": "week"}
            elif getattr(event, "within_months", False):
                body = {"approx": "month"}
            else:
                return
            await to_server({"owner": a.uid, "presence": True, "tg_chat": key, **body})
        except Exception as e:
            log("presence skipped:", type(e).__name__)

    @a.client.on(events.NewMessage())
    async def on_message(event):
        try:
            chat_id = utils.get_peer_id(event.message.peer_id)
            key = str(chat_id)
            rule = a.chats.get(key)
            kind = "user" if event.is_private else "channel" if event.is_channel and not event.is_group else "group"
            chat = None
            if rule is None:
                if not (a.auto_private and kind == "user"):
                    return
                chat = await event.get_chat()
                if not private_ok(chat_id, chat):
                    return
            if event.message.id in a.sent:
                return
            text = describe(event.message)
            if not text:
                return
            if chat is None and kind == "user":
                chat = await event.get_chat()
            sender = await event.get_sender()
            mk = media_kind(event.message)
            if time.time() - a.prof_at.get(key, 0) >= PROFILE_EVERY:
                asyncio.create_task(delayed_profile(a, event, key, kind))   # after the message: the server creates the chat from it
            lag = time.time() - event.message.date.timestamp()
            if lag > 20:
                log("live message came late:", int(lag), "s after it was sent")
            topic = await topic_fields(a, key, event.message)
            async with chat_lock(a.uid, key):
              await to_server({
                "owner": a.uid, "tg_chat": key, "kind": kind, "title": title_of(chat) if chat is not None else "", "saved": bool(getattr(chat, "is_self", False)),
                "tg_msg": event.message.id, "author": display_name(sender) or "?", "out": bool(event.message.out),
                "text": text[:4000], "ts": int(event.message.date.timestamp() * 1000),
                "reply_to": reply_id(event.message), "geo": geo_of(event.message), **fwd_fields(event.message), **topic,
              }, locked=True)
            if mk:
                # the message is there at once as a mark ("[Фото]", "[Видео]"); the file follows in the background and replaces it, so a big
                # film neither delays its own message nor holds back the ones after it
                fill = asyncio.create_task(fill_media(a, event.message, mk, {
                    "tg_chat": key, "chat_kind": kind, "title": title_of(chat) if chat is not None else "", "saved": "1" if getattr(chat, "is_self", False) else "", "tg_msg": event.message.id,
                    "author": display_name(sender) or "?", "out": bool(event.message.out), "caption": (event.message.message or "")[:4000],
                    "ts": int(event.message.date.timestamp() * 1000), "reply_to": reply_id(event.message), "upgrade": True, **fwd_fields(event.message), **topic,
                }))
                FILLS.add(fill)
                fill.add_done_callback(FILLS.discard)
        except Exception as e:  # a bad message must not stop the others
            log("message skipped:", type(e).__name__)

    start_upgrade(a)


FILLS = set()   # the background downloads that put a file into a message already shown


async def fill_media(a: Acct, msg, mk: str, meta: dict):
    """The file of a message that is already shown as a mark. If it cannot be fetched now the mark stays and the upgrade pass tries again later."""
    try:
        await upload_media(a, msg, mk, meta)
    except Exception as e:
        log("file of a message skipped:", type(e).__name__)


async def delayed_profile(a: Acct, event, key: str, kind: str):
    await asyncio.sleep(3)
    try:
        await sync_profile(a, await event.get_chat(), key, kind)
    except Exception as e:
        log("profile sync skipped:", type(e).__name__)


def reply_id(msg):
    """The id of the message this one answers (a reply to a story or another odd header has none; in a topic the header
    that only names the topic is no reply)."""
    rt = getattr(msg, "reply_to", None)
    rid = getattr(rt, "reply_to_msg_id", None)
    if rt is not None and getattr(rt, "forum_topic", False):
        top = getattr(rt, "reply_to_top_id", None)
        if not top or rid == top:
            return None
    return rid


def topic_of(msg):
    """The id of the topic a message of a group with topics belongs to (None: an ordinary chat, or the General topic)."""
    rt = getattr(msg, "reply_to", None)
    if rt is not None and getattr(rt, "forum_topic", False):
        t = getattr(rt, "reply_to_top_id", None) or getattr(rt, "reply_to_msg_id", None)
        return t if t and t > 1 else None
    return None


def album_fields(msg) -> dict:
    """The pictures and videos Telegram sent as one album share a number (grouped_id): Suhbat-dosh draws them as one block."""
    g = getattr(msg, "grouped_id", None)
    return {"tg_album": str(g)} if g else {}


async def topic_fields(a: Acct, key: str, msg) -> dict:
    """tg_topic / topic_title / topic_color (and the album) for the payload of a message."""
    return {**await topic_only(a, key, msg), **album_fields(msg)}


async def topic_only(a: Acct, key: str, msg) -> dict:
    """tg_topic / topic_title / topic_color for the payload of a message that belongs to a topic (the titles are fetched once and kept)."""
    t = topic_of(msg)
    if not t or MOCK:
        return {"tg_topic": t} if t else {}
    c = a.topics.setdefault(key, {"at": 0.0, "map": {}})
    if t not in c["map"] and time.time() - c["at"] > 60 or time.time() - c["at"] > 900:
        c["at"] = time.time()
        try:
            from telethon.tl.functions.channels import GetForumTopicsRequest
            r = await a.client(GetForumTopicsRequest(channel=await a.client.get_input_entity(int(key)), offset_date=None, offset_id=0, offset_topic=0, limit=100))
            for x in r.topics:
                c["map"][x.id] = (getattr(x, "title", "") or "", getattr(x, "icon_color", None))
        except Exception as e:
            log("topics not fetched:", type(e).__name__)
    title, color = c["map"].get(t, ("", None))
    return {"tg_topic": t, "topic_title": title, **({"topic_color": color} if isinstance(color, int) else {})}


async def copy_dialog(a: Acct, d, limit=None, media_since=None):
    """The recent history of one personal chat, oldest first. Messages newer than media_since come with their photos, videos and files at once."""
    kind = "user" if d.is_user else "channel" if d.is_channel and not d.is_group else "group"
    msgs = []
    a.backfill["current"] = ((title_of(d.entity) if d.is_user else d.name) or "")[:60]

    async def flush():
        for m in reversed(msgs):
            a.backfill["msgs"] = a.backfill.get("msgs", 0) + 1
            sender = await m.get_sender()
            topic = await topic_fields(a, str(d.id), m)
            mk = media_kind(m) if (BACKFILL_MEDIA or (media_since and m.date.timestamp() >= media_since)) else None
            if mk and await upload_media(a, m, mk, {
                "tg_chat": str(d.id), "chat_kind": kind, "title": (title_of(d.entity) if d.is_user else d.name) or "", "saved": "1" if getattr(d.entity, "is_self", False) else "", "backfill": True, "tg_msg": m.id, "author": display_name(sender) or "?",
                "out": bool(m.out), "caption": (getattr(m, "message", "") or "")[:4000], "ts": int(m.date.timestamp() * 1000), "reply_to": reply_id(m), **fwd_fields(m), **topic,
            }):
                continue
            await to_server({
                "owner": a.uid, "tg_chat": str(d.id), "kind": kind, "title": (title_of(d.entity) if d.is_user else d.name) or "", "saved": bool(getattr(d.entity, "is_self", False)), "backfill": True, "tg_msg": m.id,
                "author": display_name(sender) or "?", "out": bool(m.out), "text": describe(m)[:4000], "ts": int(m.date.timestamp() * 1000), "reply_to": reply_id(m),
                "geo": geo_of(m), **fwd_fields(m), **topic,
            })
        msgs.clear()

    # newest first, in portions of 300 (a chat of a hundred thousand messages is never held in memory whole)
    async for m in a.client.iter_messages(d.entity, limit=limit or (CHANNEL_HISTORY if kind == "channel" else BACKFILL_MESSAGES) or None):   # channels: only the recent posts
        if describe(m):
            msgs.append(m)
        if len(msgs) >= 300:
            await flush()
    await flush()
    await sync_profile(a, d.entity, str(d.id), kind)


async def copy_picked(a: Acct, keys):
    async with HEAVY:
        try:
            async for d in a.client.iter_dialogs(limit=BACKFILL_DIALOGS):
                if str(d.id) in keys:
                    await copy_dialog(a, d)
        except Exception as e:
            log("history of a picked chat skipped:", repr(e)[:80])


async def run_backfill(a: Acct):
    """Copy the recent history of every personal chat once (quietly: no notifications, nothing unread)."""
    a.backfill = {"state": "queued", "done": 0, "total": 0}
    async with HEAVY:
        a.backfill = {"state": "running", "done": 0, "total": 0, "msgs": 0, "started": int(time.time())}
        await _run_backfill(a)


async def _run_backfill(a: Acct):
    try:
        if MOCK:
            dialogs_ = [d for d in await a.client.dialogs() if d["type"] == "user"]
            a.backfill["total"] = len(dialogs_)
            for d in dialogs_:
                for m in await a.client.history(d["id"], BACKFILL_MESSAGES):
                    a.backfill["msgs"] = a.backfill.get("msgs", 0) + 1
                    await to_server({"owner": a.uid, "tg_chat": str(d["id"]), "kind": "user", "title": d["title"], "backfill": True, **m})
                a.backfill["done"] += 1
            a.backfill["state"] = "done"
            await to_server({"owner": a.uid, "sync_done": True})
            return
        todo = []
        async for d in a.client.iter_dialogs(limit=BACKFILL_DIALOGS):
            if (d.is_user and private_ok(d.id, d.entity)) or (not d.is_user and str(d.id) in a.chats):   # picked groups and channels get their whole history too
                todo.append(d)
        a.backfill["total"] = len(todo)
        for d in todo:
            try:
                await copy_dialog(a, d)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # one odd chat must not stop the other fifteen
                log("a chat was skipped in the history copy:", repr(e)[:100])
                a.backfill["errors"] = a.backfill.get("errors", 0) + 1
            a.backfill["done"] += 1
            await asyncio.sleep(0.6)  # be gentle with Telegram's limits
        a.backfill["state"] = "done"
        a.synced = True
        a.deep = True
        a.save_list()
        await to_server({"owner": a.uid, "sync_done": True})
    except asyncio.CancelledError:
        a.backfill["state"] = "stopped"
    except Exception as e:
        log("backfill failed:", repr(e)[:100])
        a.backfill["state"] = "error"


async def sync_recent(a: Acct):
    """A light pass over the newest messages of the chats that had activity lately: nothing a dropped connection missed stays missing."""
    if not a.me or a.backfill["state"] in ("running", "queued"):
        return
    n = 0
    async with HEAVY:
        recent = time.time() - RECENT_DAYS * 86400
        async for d in a.client.iter_dialogs(limit=BACKFILL_DIALOGS):
            key = str(d.id)
            if (d.is_user and private_ok(d.id, d.entity)) or key in a.chats:
                # the name, @username, phone and photo of every copied chat, however quiet it is (a few hours apart per chat)
                if await sync_profile(a, d.entity, key, "user" if d.is_user else "channel" if d.is_channel and not d.is_group else "group"):
                    await asyncio.sleep(0.3)
            # personal chats (when they are mirrored by default) and the groups and channels that were picked: topics of a forum come along
            if not ((d.is_user and a.auto_private and private_ok(d.id, d.entity)) or (not d.is_user and key in a.chats)):
                continue
            if not (d.unread_count or (d.date and d.date.timestamp() > recent)):
                continue
            try:
                await copy_dialog(a, d, limit=40, media_since=(a.last_sync or a.last_ok) - 600)
            except Exception as e:
                log("recent sync skipped a chat:", repr(e)[:80])
            n += 1
            await asyncio.sleep(0.4)
    a.last_sync = time.time()
    log("recent sync done for", a.uid, "chats:", n)


READY = False   # false while the saved sessions are still being connected after a start


async def start_existing():
    """On start: continue with every saved session (in the background: the bridge already answers, so nobody waits to link an account)."""
    global READY
    try:
        await _start_existing()
    finally:
        READY = True


async def _start_existing():
    os.makedirs(DATA, exist_ok=True)
    first = []
    for name in os.listdir(DATA):
        m = re.fullmatch(r"session-(\d{1,12})\.bin", name)
        if not m:
            continue
        a = acct(m.group(1))
        a.load_list()
        try:
            with open(a.session_file, "rb") as f:
                raw = unseal(f.read())
        except Exception:
            log("a saved session cannot be read: sign in again")
            continue
        if MOCK:
            a.client = MockClient()
            a.client.authorized = True
            a.me = {"name": "Мок Аккаунт", "username": f"mock_{a.uid}"}
            continue
        # each account on its own: one that cannot be reached (no network yet after a reboot) never holds back or stops the others
        a.pending = True
        tried = asyncio.Event()
        first.append(tried)
        t = asyncio.create_task(keep_connecting(a, raw, tried))
        FILLS.add(t)
        t.add_done_callback(FILLS.discard)
        await asyncio.sleep(1.0)
    for tried in first:
        await tried.wait()


async def keep_connecting(a: Acct, raw: str, tried: asyncio.Event):
    """Connect a saved session, trying again (up to every five minutes) for as long as the session is kept."""
    delay = RETRY_FIRST
    try:
        while not a.me and os.path.exists(a.session_file):
            try:
                await connect_saved(a, raw)
                return
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log("account", a.uid, "not connected yet:", type(e).__name__, "- next try in", delay, "s")
                try:
                    await a.client.disconnect()
                except Exception:
                    pass
            tried.set()
            await asyncio.sleep(delay)
            delay = min(delay * 2, 300)
    finally:
        a.pending = False
        tried.set()


async def connect_saved(a: Acct, raw: str):
    a.client = telethon_client(raw)
    await asyncio.wait_for(a.client.connect(), CONNECT_TIMEOUT)
    if not await asyncio.wait_for(a.client.is_user_authorized(), CONNECT_TIMEOUT):
        log("a session was ended on Telegram's side")
        await a.wipe()
        return
    me = await asyncio.wait_for(a.client.get_me(), CONNECT_TIMEOUT)
    if not os.path.exists(a.session_file):   # disconnected by the person while we were connecting
        await a.client.disconnect()
        return
    a.me = {"name": display_name(me), "username": getattr(me, "username", "") or "", "phone": getattr(me, "phone", "") or ""}
    attach_handlers(a)
    try:
        await asyncio.wait_for(a.client.catch_up(), 120)  # everything that arrived, was edited or deleted while this service was not running
    except Exception as e:
        log("catch-up failed:", type(e).__name__)
    log("connected account", a.uid)
    t = asyncio.create_task(catchup_loop(a))   # a safety net for updates that Telegram holds back after a gap
    FILLS.add(t)
    t.add_done_callback(FILLS.discard)
    if not a.synced or not a.deep:   # an account copied the old short way (150 messages) gets the whole history once
        a.bf_task = asyncio.create_task(delayed_backfill(a))


CATCHUP_EVERY = int(os.environ.get("CATCHUP_EVERY", "45"))
CONNECT_TIMEOUT = int(os.environ.get("CONNECT_TIMEOUT", "90"))
RETRY_FIRST = int(os.environ.get("CONNECT_RETRY", "10"))


async def catchup_loop(a: Acct):
    """Telegram sometimes keeps updates back (after a reconnect or its own internal errors) and delivers them minutes later in one burst.
    Asking for the difference every little while brings them in at once; with nothing new it is a single cheap call."""
    while a.client is not None and a.me:
        await asyncio.sleep(CATCHUP_EVERY)
        try:
            await asyncio.wait_for(a.client.catch_up(), timeout=60)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log("periodic catch-up skipped:", type(e).__name__)


async def delayed_backfill(a: Acct):
    await asyncio.sleep(5)
    if a.me and a.backfill["state"] != "running":
        await run_backfill(a)


# ---------------------------------------------------------------- HTTP
@web.middleware
async def guard(request, handler):
    if request.path == "/health":
        return await handler(request)
    given = request.headers.get("Authorization", "")
    if not TOKEN or not hmac.compare_digest(given, f"Bearer {TOKEN}"):
        return web.json_response({"error": "forbidden"}, status=403)
    try:
        return await handler(request)
    except web.HTTPException:
        raise
    except Exception as e:
        log("error:", type(e).__name__)
        return web.json_response({"error": "bridge_error"}, status=500)


def who(request) -> Acct:
    return acct(request.query.get("u", ""))


async def accounts(_r):
    """For the administrator's panel: who is connected right now and how the first copy is going."""
    return web.json_response({"accounts": {u: {"connected": bool(a.me and a.client and a.client.is_connected()), "synced": a.synced, "backfill": a.backfill["state"],
                                               "last_sync": int(a.last_sync), "resyncing": bool(a.resync_task and not a.resync_task.done()),
                                               "deep": a.deep, "progress": {k: a.backfill.get(k) for k in ("state", "done", "total", "msgs", "errors", "current", "started")}}
                                           for u, a in ACCTS.items() if a.me}})


async def resync(r):
    """The daily check asks every account to catch up on the newest messages of its chats now (in the background; /accounts shows when it is done)."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    if not MOCK and a.client is not None and not a.client.is_connected():
        try:
            await asyncio.wait_for(a.client.connect(), 40)
        except Exception:
            return web.json_response({"error": "not_connected"}, status=503)

    async def run():
        try:
            if not MOCK:
                a.last_sync = 0
                a.last_ok = time.time() - 2 * 3600   # the photos and files of the last hours come along
                await sync_recent(a)
        except Exception as e:
            log("resync failed:", type(e).__name__)
        finally:
            a.last_sync = time.time()
    if a.resync_task is None or a.resync_task.done():
        a.resync_task = asyncio.create_task(run())
    return web.json_response({"ok": True})


async def restart(_r):
    """Stop the process; Docker starts it again and every saved session reconnects. Asked for by the administrator through the watchman."""
    log("restart asked for by the administrator")
    if not MOCK:
        asyncio.get_running_loop().call_later(1.0, os._exit, 0)
    return web.json_response({"ok": True})


async def health(_r):
    return web.json_response({"ok": True, "accounts": sum(1 for a in ACCTS.values() if a.me), "mock": MOCK})


async def login_task(a: Acct):
    L = a.login
    try:
        if MOCK:
            await asyncio.sleep(float(os.environ.get("MOCK_LOGIN_DELAY", "1.5")))
            a.client.authorized = True
            a.me = {"name": "Мок Аккаунт", "username": f"mock_{a.uid}"}
            await a.persist_session()
            a.save_list()
            L["status"] = "done"
            start_upgrade(a)
            return
        while True:
            try:
                await L["qr"].wait(timeout=30)
                break
            except asyncio.TimeoutError:
                if time.time() - L["started"] > 120:
                    L["status"] = "expired"
                    log("login: the code was not scanned in time, account", a.uid)
                    return
                await L["qr"].recreate()
                L["url"] = L["qr"].url
            except Exception as e:
                from telethon.errors import SessionPasswordNeededError
                if isinstance(e, SessionPasswordNeededError):
                    L["status"] = "password"
                    return
                raise
        await finish_login(a)
    except Exception as e:
        log("login failed:", type(e).__name__, str(e)[:120], "account", a.uid)
        L["status"] = "error"


async def finish_login(a: Acct):
    me = await a.client.get_me()
    a.me = {"name": display_name(me), "username": getattr(me, "username", "") or "", "phone": getattr(me, "phone", "") or ""}
    await a.persist_session()
    a.save_list()
    attach_handlers(a)
    a.login["status"] = "done"
    log("connected account", a.uid)
    t = asyncio.create_task(catchup_loop(a))
    FILLS.add(t)
    t.add_done_callback(FILLS.discard)


async def login_start(r):
    a = who(r)
    if a.me or ((not READY or a.pending) and os.path.exists(a.session_file)):
        return web.json_response({"error": "already_linked"}, status=409)
    if not MOCK and (not API_ID or not API_HASH):
        return web.json_response({"error": "no_api_keys"}, status=503)
    if a.login and a.login.get("task"):
        a.login["task"].cancel()
    if a.client is not None and not MOCK:
        try:   # the connection of the previous attempt is closed: attempts do not pile up
            await asyncio.wait_for(a.client.disconnect(), timeout=5)
        except Exception:
            pass
    log("login: a code is asked for, account", a.uid)
    if MOCK:
        a.client = MockClient()
        a.login = {"status": "waiting", "url": f"tg://login?token=MOCK{a.uid}", "started": time.time()}
    else:
        a.client = telethon_client()
        await a.client.connect()
        qr = await a.client.qr_login()
        a.login = {"status": "waiting", "qr": qr, "url": qr.url, "started": time.time()}
    a.login["task"] = asyncio.create_task(login_task(a))
    return web.json_response({"url": a.login["url"], "expires_in": 120})


def login_error(e) -> web.Response:
    """What went wrong with a phone or a code, in words the page knows."""
    name = type(e).__name__
    if name.startswith("FloodWait") or name == "FloodError":
        return web.json_response({"error": "too_many_requests", "wait": int(getattr(e, "seconds", 0) or 0)}, status=429)
    table = {"PhoneNumberInvalidError": "invalid_phone", "PhoneNumberBannedError": "phone_banned", "PhoneNumberFloodError": "too_many_requests",
             "PhoneCodeInvalidError": "wrong_code", "PhoneCodeEmptyError": "wrong_code", "PhoneCodeExpiredError": "code_expired",
             "ApiIdInvalidError": "bridge_error", "PhonePasswordFloodError": "too_many_requests"}
    return web.json_response({"error": table.get(name, "bridge_error")}, status=400)


async def login_phone(r):
    """A person with one phone cannot scan a QR code with itself: the code comes to the Telegram app on that same phone."""
    a = who(r)
    if a.me or ((not READY or a.pending) and os.path.exists(a.session_file)):
        return web.json_response({"error": "already_linked"}, status=409)
    if not MOCK and (not API_ID or not API_HASH):
        return web.json_response({"error": "no_api_keys"}, status=503)
    phone = re.sub(r"[^0-9]", "", str((await r.json()).get("phone", "")))
    if not 7 <= len(phone) <= 15:
        return web.json_response({"error": "invalid_phone"}, status=400)
    if a.login and a.login.get("task"):
        a.login["task"].cancel()
    if a.client is not None and not MOCK:
        try:
            await asyncio.wait_for(a.client.disconnect(), timeout=5)
        except Exception:
            pass
    try:
        if MOCK:
            a.client = MockClient()
            a.login = {"status": "code", "phone": phone, "hash": "mock", "started": time.time(), "tries": 0}
        else:
            a.client = telethon_client()
            await a.client.connect()
            sent = await a.client.send_code_request("+" + phone)
            a.login = {"status": "code", "phone": phone, "hash": sent.phone_code_hash, "started": time.time(), "tries": 0}
    except Exception as e:
        log("login by phone failed:", type(e).__name__, "account", a.uid)
        return login_error(e)
    log("login by phone: a code was sent, account", a.uid)
    return web.json_response({"status": "code"})


async def login_code(r):
    a = who(r)
    L = a.login
    if not L or L.get("status") != "code":
        return web.json_response({"error": "no_login"}, status=409)
    if time.time() - L["started"] > 600:
        L["status"] = "expired"
        return web.json_response({"error": "code_expired"}, status=400)
    L["tries"] = L.get("tries", 0) + 1
    if L["tries"] > 6:
        return web.json_response({"error": "too_many_requests"}, status=429)
    code = re.sub(r"[^0-9]", "", str((await r.json()).get("code", "")))
    if not code:
        return web.json_response({"error": "wrong_code"}, status=400)
    try:
        if MOCK:
            if code == "22222":
                raise type("SessionPasswordNeededError", (Exception,), {})()
            if code != "11111":
                raise type("PhoneCodeInvalidError", (Exception,), {})()
            a.client.authorized = True
            a.me = {"name": "Мок Аккаунт", "username": f"mock_{a.uid}"}
            await a.persist_session()
            a.save_list()
            L["status"] = "done"
            start_upgrade(a)
        else:
            await a.client.sign_in("+" + L["phone"], code, phone_code_hash=L["hash"])
            await finish_login(a)
    except Exception as e:
        if type(e).__name__ == "SessionPasswordNeededError":
            L["status"] = "password"
            return web.json_response({"status": "password"})
        log("login code failed:", type(e).__name__, "account", a.uid)
        return login_error(e)
    return web.json_response({"status": "done", "account": a.me})


async def login_status(r):
    a = who(r)
    L = a.login
    # a saved session that is still being connected after a start is not an ended one: the server must not forget the link
    waiting = a.me is None and (not READY or a.pending) and os.path.exists(a.session_file)
    linked = a.me is not None or waiting
    if not L:
        return web.json_response({"status": "none", "linked": linked, "starting": waiting, "account": a.me})
    return web.json_response({"status": L["status"], "linked": linked, "starting": waiting, "url": L.get("url"), "account": a.me if L["status"] == "done" else None})


async def login_password(r):
    a = who(r)
    L = a.login
    if not L or L["status"] != "password":
        return web.json_response({"error": "no_login"}, status=409)
    pw = (await r.json()).get("password", "")
    try:
        await a.client.sign_in(password=pw)
    except Exception as e:
        return web.json_response({"error": "wrong_password" if "Password" in type(e).__name__ else "bridge_error"}, status=400)
    if MOCK:
        a.me = {"name": "Мок Аккаунт", "username": f"mock_{a.uid}"}
        await a.persist_session()
        a.save_list()
        L["status"] = "done"
        start_upgrade(a)
        return web.json_response({"status": "done", "account": a.me})
    await finish_login(a)
    return web.json_response({"status": "done", "account": a.me})


async def dialogs(r):
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    if MOCK:
        return web.json_response({"dialogs": await a.client.dialogs()})
    out = []
    async for d in a.client.iter_dialogs(limit=200):
        if d.is_user and not private_ok(d.id, d.entity):
            continue
        kind = "channel" if d.is_channel and not d.is_group else "group" if d.is_group else "user"
        out.append({"id": d.id, "title": d.name or "?", "type": kind, "unread": d.unread_count})
    return web.json_response({"dialogs": out})


async def set_chats(r):
    """{ auto_private, chats: [{ id, two_way }] }: the rules the bridge applies to what arrives and to what may be sent."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    body = await r.json()
    a.auto_private = bool(body.get("auto_private", True))
    before = set(a.chats)
    a.chats = {str(c["id"]): {"two_way": bool(c.get("two_way")), "photo": str(c.get("photo") or "")} for c in body.get("chats", [])[:600]}
    a.save_list()
    fresh = set(a.chats) - before
    if fresh and a.deep and not MOCK:
        asyncio.create_task(copy_picked(a, fresh))   # a group or channel that was just picked gets its whole history at once
    return web.json_response({"ok": True, "count": len(a.chats)})


async def backfill(r):
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    if a.backfill["state"] != "running":
        a.bf_task = asyncio.create_task(run_backfill(a))
    return web.json_response({"ok": True})


async def backfill_status(r):
    return web.json_response(who(r).backfill)


async def send(r):
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    body = await r.json()
    chat = str(body.get("chat"))
    if not may_answer(a, chat):
        return web.json_response({"error": "read_only"}, status=403)
    text = str(body.get("text", ""))[:4000]
    if not text.strip():
        return web.json_response({"error": "empty"}, status=400)
    reply = body.get("reply_to")
    topic = body.get("tg_topic")
    topic = int(topic) if str(topic or "").isdigit() and int(topic) > 1 else None
    if MOCK:
        mid = await a.client.send(int(chat), text, reply, topic)
    elif topic and reply and int(reply) != topic:
        # an answer to a message inside a topic: Telegram needs both the message and the topic
        from telethon.tl.functions.messages import SendMessageRequest
        from telethon.tl.types import InputReplyToMessage
        peer = await a.client.get_input_entity(int(chat))
        upd = await a.client(SendMessageRequest(peer=peer, message=text, random_id=int.from_bytes(os.urandom(7), "big"),
                                                reply_to=InputReplyToMessage(reply_to_msg_id=int(reply), top_msg_id=topic)))
        mid = next((u.message.id for u in getattr(upd, "updates", []) if hasattr(u, "message") and getattr(u.message, "id", None)), None)
        if mid is None:
            mid = getattr(upd, "id", 0)
    else:
        m = await a.client.send_message(int(chat), text, reply_to=int(reply) if reply else topic)
        mid = m.id
    a.sent.append(mid)
    return web.json_response({"tg_msg": mid})


SEND_MAX = 50 * 1024 * 1024


def _ogg_opus(data: bytes):
    """WebM/Opus or M4A/AAC in, Ogg/Opus (mono, 48 kHz) out. PyAV carries its own ffmpeg libraries: nothing is installed in the system."""
    import io
    import av
    inp = av.open(io.BytesIO(data))
    buf = io.BytesIO()
    out = av.open(buf, "w", format="ogg")
    stream = out.add_stream("libopus", rate=48000)
    stream.bit_rate = 32000
    resampler = av.AudioResampler(format="s16", layout="mono", rate=48000)
    for frame in inp.decode(audio=0):
        for f in resampler.resample(frame):
            for pkt in stream.encode(f):
                out.mux(pkt)
    for f in resampler.resample(None):
        for pkt in stream.encode(f):
            out.mux(pkt)
    for pkt in stream.encode(None):
        out.mux(pkt)
    out.close()
    inp.close()
    return buf.getvalue()


async def to_ogg_opus(data: bytes):
    """Telegram shows a voice message only as Ogg/Opus; what a phone or browser records (WebM/Opus, M4A) is converted. None: failed."""
    try:
        out = await asyncio.wait_for(asyncio.get_running_loop().run_in_executor(None, _ogg_opus, data), 60)
        return out or None
    except Exception as e:
        log("voice conversion failed:", type(e).__name__)
        return None


async def send_file(r):
    """A photo, voice message, video, audio or file written here goes to the Telegram chat (only where answering from here is allowed)."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    q = r.query
    chat = str(q.get("chat", ""))
    if not may_answer(a, chat):
        return web.json_response({"error": "read_only"}, status=403)
    kind = q.get("kind", "file")
    if kind not in ("image", "video", "voice", "audio", "file"):
        return web.json_response({"error": "unsupported"}, status=400)
    data = await r.read()
    if not data or len(data) > SEND_MAX:
        return web.json_response({"error": "file_too_big"}, status=413)
    name = re.sub(r"[^\w.\- ()]", "_", q.get("name", "file"))[:80] or "file"
    caption = q.get("caption", "")[:1000]
    reply = int(q["reply_to"]) if q.get("reply_to", "").isdigit() else None
    topic = int(q["tg_topic"]) if q.get("tg_topic", "").isdigit() and int(q["tg_topic"]) > 1 else None
    if topic and not reply:
        reply = topic   # a file written in a topic: the topic is the thing it answers
    try:
        duration = int(float(q.get("duration") or 0))
    except ValueError:
        duration = 0
    if kind == "voice":
        converted = await to_ogg_opus(data)
        if converted:
            data, name = converted, "voice.ogg"
    if MOCK:
        mid = await a.client.send_file_bytes(int(chat), data, name, kind, caption, reply, duration)
    else:
        import io
        from telethon.tl.types import DocumentAttributeAudio
        f = io.BytesIO(data)
        f.name = name
        opts = {"caption": caption or None, "reply_to": reply}
        if kind == "voice":
            opts.update(voice_note=True, attributes=[DocumentAttributeAudio(duration=duration, voice=True)])
        elif kind == "video":
            opts.update(supports_streaming=True)
        elif kind == "file":
            opts.update(force_document=True)
        m = await a.client.send_file(int(chat), f, **opts)
        mid = m.id
    a.sent.append(mid)
    return web.json_response({"tg_msg": mid})


async def edit_back(r):
    """Edited here → edited in Telegram too (text or the caption of a file; only the person's own messages, the server checks that)."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    body = await r.json()
    chat = str(body.get("chat"))
    mid = str(body.get("id", ""))
    text = str(body.get("text", ""))[:4000]
    if not re.fullmatch(r"-?\d{1,20}", chat) or not re.fullmatch(r"\d{1,12}", mid) or not text.strip():
        return web.json_response({"error": "invalid"}, status=400)
    try:
        if MOCK:
            await a.client.edit(int(chat), int(mid), text)
        else:
            await a.client.edit_message(int(chat), int(mid), text)
    except Exception as e:
        log("edit:", type(e).__name__)
        return web.json_response({"error": "telegram_refused"}, status=502)
    return web.json_response({"ok": True})


async def delete_back(r):
    """Deleted here → deleted in Telegram too, for everybody in the chat (the person decided so; the server keeps its own record of what it was)."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    body = await r.json()
    chat = str(body.get("chat"))
    ids = [int(i) for i in (body.get("ids") or []) if str(i).lstrip("-").isdigit()][:100]
    if not re.fullmatch(r"-?\d{1,20}", chat) or not ids:
        return web.json_response({"error": "invalid"}, status=400)
    try:
        if MOCK:
            await a.client.delete(int(chat), ids)
        else:
            await a.client.delete_messages(int(chat), ids, revoke=True)
    except Exception as e:
        log("delete:", type(e).__name__)
        return web.json_response({"error": "telegram_refused"}, status=502)
    return web.json_response({"ok": True})


async def delete_chat_back(r):
    """A personal chat deleted here is deleted in Telegram too: the whole history, for both sides (the person confirmed it; the server keeps its own record)."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    body = await r.json()
    chat = str(body.get("chat"))
    if not re.fullmatch(r"\d{1,20}", chat):   # personal chats only (their ids are positive): a group or a channel would only be left, not deleted
        return web.json_response({"error": "invalid"}, status=400)
    try:
        if MOCK:
            await a.client.delete_chat(int(chat))
        else:
            await a.client.delete_dialog(await a.client.get_input_entity(int(chat)), revoke=True)
    except Exception as e:
        log("delete chat:", type(e).__name__)
        return web.json_response({"error": "telegram_refused"}, status=502)
    return web.json_response({"ok": True})


async def read_back(r):
    """The chat was read here: mark it read in Telegram too (only for chats that may be answered from here)."""
    a = who(r)
    if not a.me:
        return web.json_response({"error": "not_linked"}, status=409)
    body = await r.json()
    chat = str(body.get("chat"))
    if not may_answer(a, chat):
        return web.json_response({"error": "read_only"}, status=403)
    if not MOCK:
        await a.client.send_read_acknowledge(int(chat), max_id=int(body.get("max_id") or 0))
    else:
        a.read_acks = getattr(a, "read_acks", []) + [[chat, int(body.get("max_id") or 0)]]
    return web.json_response({"ok": True})


async def mock_event(r):
    """Tests only: something happened in Telegram (an edit, a deletion, a read) or ask what was sent back."""
    if not MOCK:
        return web.json_response({"error": "forbidden"}, status=403)
    a = who(r)
    b = await r.json()
    if b.get("type") == "acks":
        return web.json_response({"acks": getattr(a, "read_acks", [])})
    if b.get("type") == "edits":
        return web.json_response({"edited": getattr(a.client, "edited", [])})
    if b.get("type") == "deletes":
        return web.json_response({"deleted": getattr(a.client, "deleted", []), "deleted_chats": getattr(a.client, "deleted_chats", [])})
    if not a.me:
        return web.json_response({"forwarded": False})
    key = str(b.get("chat", ""))
    if b["type"] == "edit":
        await to_server({"owner": a.uid, "edit": True, "tg_chat": key, "tg_msg": b["msg"], "text": b["text"], "ts": int(time.time() * 1000)})
    elif b["type"] == "delete":
        await to_server({"owner": a.uid, "deleted": True, "tg_chat": key if b.get("with_chat", True) else "", "ids": b["ids"]})
    elif b["type"] == "read":
        await to_server({"owner": a.uid, "read": True, "tg_chat": key, "max_id": b["max_id"]})
    elif b["type"] == "read_out":
        await to_server({"owner": a.uid, "read_out": True, "tg_chat": key, "max_id": b["max_id"]})
    return web.json_response({"forwarded": True})


async def logout(r):
    """End the session on Telegram's side and delete everything kept for this account."""
    a = who(r)
    try:
        if a.client:
            if MOCK:
                await a.client.log_out()
            else:
                if await a.client.is_user_authorized():
                    await a.client.log_out()
                await a.client.disconnect()
    except Exception as e:
        log("logout:", type(e).__name__)
    await a.wipe()
    return web.json_response({"ok": True})


async def mock_last(r):
    """Tests only: what was last sent to Telegram as a file."""
    if not MOCK:
        return web.json_response({"error": "forbidden"}, status=403)
    return web.json_response(getattr(who(r).client, "last_file", None) or {})


async def mock_message(r):
    """Tests only: pretend that a message arrived in Telegram."""
    if not MOCK:
        return web.json_response({"error": "forbidden"}, status=403)
    a = who(r)
    b = await r.json()
    key = str(b["chat"])
    kind = b.get("kind", "user")
    if not a.me:
        return web.json_response({"forwarded": False})
    if key not in a.chats and not (a.auto_private and kind == "user"):
        return web.json_response({"forwarded": False})
    await to_server({"owner": a.uid, "tg_chat": key, "kind": kind, "title": b.get("title", ""), "tg_msg": b["msg"], "author": b.get("author", "Кто-то"),
                     "out": bool(b.get("out")), "text": b["text"], "ts": int(time.time() * 1000), "reply_to": None})
    return web.json_response({"forwarded": True})


TINY = {
    "image": base64.b64decode("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="),
    "voice": b"OggS\x00\x02" + b"\x00" * 40,
    "video": b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 40,
    "audio": b"ID3\x03" + b"\x00" * 40,
    "sticker": b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 40,
    "gif": b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 40,
    "file": b"PK\x03\x04" + b"\x00" * 40,
}


async def mock_media(r):
    """Tests only: a picture / voice message / video arrived in Telegram (a video only when videos are switched on)."""
    if not MOCK:
        return web.json_response({"error": "forbidden"}, status=403)
    a = who(r)
    b = await r.json()
    kind = b["kind"]
    key = str(b["chat"])
    if not a.me or (key not in a.chats and not a.auto_private) or (kind == "video" and not VIDEO_ON):
        return web.json_response({"forwarded": False})
    if b.get("placeholder"):
        # the message was copied as a mark; its file can still be fetched (what the upgrade pass is for)
        a.client.tg[(int(key), b["msg"])] = fake = FakeMsg(kind, int(b.get("size", 40)), b.get("name", "file.zip"), b.get("caption", ""))
        fake.mock_peer = int(key)
        if b.get("hidden"):
            a.client.hidden.add(int(key))
        if b.get("album"):
            fake.grouped_id = int(b["album"])   # an album of Telegram: the upgrade pass puts the placeholder into it
        label = {"image": "[Фото]", "voice": "[Голосовое сообщение]", "video": "[Видео]", "audio": "[Аудио]", "file": "[Файл]", "sticker": "[Стикер] 😎", "gif": "[GIF]"}[kind]
        await to_server({"owner": a.uid, "tg_chat": key, "kind": "user", "title": b.get("title", ""), "tg_msg": b["msg"], "author": b.get("author", "Кто-то"),
                         "out": False, "text": f"{label} {b.get('caption', '')}".strip(), "ts": int(time.time() * 1000), "reply_to": None})
        return web.json_response({"forwarded": True})
    ok = await post_media(a, kind, TINY[kind], {"tg_chat": key, "chat_kind": b.get("chat_kind", "user"), "title": b.get("title", ""), "tg_msg": b["msg"], "name": b.get("name", ""),
                                               "author": b.get("author", "Кто-то"), "out": bool(b.get("out")), "caption": b.get("caption", ""), "ts": int(time.time() * 1000),
                                               "duration": b.get("duration", ""), "w": b.get("w", ""), "h": b.get("h", ""), **({"tg_album": str(b["album"])} if b.get("album") else {})})
    return web.json_response({"forwarded": ok})


def app():
    a = web.Application(middlewares=[guard], client_max_size=SEND_MAX + 1024 * 1024)
    a.add_routes([
        web.get("/health", health), web.get("/accounts", accounts), web.post("/resync", resync), web.post("/restart", restart),
        web.post("/login/start", login_start), web.post("/login/phone", login_phone), web.post("/login/code", login_code), web.get("/login/status", login_status), web.post("/login/password", login_password),
        web.get("/dialogs", dialogs), web.post("/chats", set_chats), web.post("/send", send), web.post("/send-file", send_file), web.post("/logout", logout),
        web.post("/backfill", backfill), web.get("/backfill/status", backfill_status),
        web.post("/read", read_back), web.post("/delete", delete_back), web.post("/delete-chat", delete_chat_back), web.post("/edit", edit_back), web.post("/mock/event", mock_event), web.post("/mock/message", mock_message), web.get("/mock/last", mock_last), web.post("/mock/media", mock_media),
    ])
    return a


async def main():
    if len(TOKEN) < 24:
        raise SystemExit("BRIDGE_TOKEN must be at least 24 characters")
    _key()
    runner = web.AppRunner(app())
    await runner.setup()
    await web.TCPSite(runner, "0.0.0.0", PORT).start()
    log("bridge listening on", PORT, "(mock)" if MOCK else "")
    FILLS.add(asyncio.create_task(start_existing()))
    asyncio.create_task(retry_loop())
    ticks = 0
    cursor = 0
    while True:
        await asyncio.sleep(30)
        ticks += 1
        if MOCK:
            continue
        # a few accounts per tick, so each is visited about every quarter of an hour however many there are
        live = [a for a in ACCTS.values() if a.me]
        if not live:
            continue
        # the library gives up after a few failed reconnects and then stays dead: bring every dropped connection back now
        # and fetch what was missed, so Telegram messages keep arriving live
        for a in live:
            try:
                if a.client.is_connected():
                    a.last_ok = time.time()
                else:
                    await asyncio.wait_for(a.client.connect(), 40)
                    a.last_sync = 0
                    log("reconnected to Telegram for", a.uid)
                    if a.synced:
                        asyncio.create_task(sync_recent(a))
            except Exception as e:
                log("reconnect failed:", type(e).__name__)
        per_tick = max(1, -(-len(live) // 30))
        for _ in range(per_tick):
            a = live[cursor % len(live)]
            cursor += 1
            try:
                # a session may have been ended from the phone (Settings -> Devices): then forget everything about that account
                if not await a.client.is_user_authorized():
                    log("a session was ended on Telegram's side")
                    await a.wipe()
                    continue
                if a.synced and time.time() - a.last_sync > 5 * 60:
                    await sync_recent(a)
            except Exception as e:
                log("account check:", type(e).__name__)


if __name__ == "__main__":
    asyncio.run(main())
