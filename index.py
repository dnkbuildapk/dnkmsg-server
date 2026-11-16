#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
=============================================================================
  DnK Messenger — Serveur unique (relais temps réel + stockage Google Drive)
=============================================================================
  Remplace le trio « relais + archive + V4 » par UN seul processus :

    - Relais WebSocket (/ws) compatible avec le protocole de l'APK v1
    - Signalisation d'appels (CALL_* / WEBRTC_*)
    - Stockage sur Google Drive (un dossier par client) à la place de SQLite
    - Notifications FCM (API HTTP v1, jeton fourni par le GAS)
    - Restauration de compte directe (plus de tunnel d'archive)
    - Version web embarquée (GET /) installable comme PWA (manifeste + service worker + icônes)

  Configuration (secrets) : jamais ici. Le serveur interroge le GAS
  (action=config) qui lit les feuilles API_DRIVE_CONFIG et FCM_CONFIG et
  renvoie des jetons d'accès à durée courte.

  Dépendances : AUCUNE (Python 3.8+ stdlib uniquement, compatible Termux).

  Lancement :
      export DNK_GAS_SECRET="<secret affiché dans la page du GAS, onglet Serveur>"
      python3 dnk_server.py
  Sans secret : mode LOCAL (dossier ./data_local), pratique pour tester.
=============================================================================
"""

import asyncio
import base64
import datetime
import hashlib
import json
import logging
import os
import random
import re
import secrets
import struct
import sys
import zlib
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional, Set, Tuple


VERSION = "6.0.0"
DEFAULT_GAS_SECRET = "50301fcf414c418d9b20bf51e7a40ab2df49cbe3f1e94ad18da34f055638a0cc"   # à régénérer dans le GAS après vos tests
DEFAULT_GAS_URL = "https://script.google.com/macros/s/AKfycbxyPtNsXwvJyBx74JT97WT-FTCLJtSyDjwWHNl3x3JjURi_fb1hMhugdmQl0H9ftH9I7Q/exec"

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("DnK")


# =============================================================================
#  CONFIGURATION LOCALE (aucun secret Drive/FCM ici : tout vient du GAS)
# =============================================================================
def load_conf() -> dict:
    conf: Dict[str, Any] = {
        "gas_url": DEFAULT_GAS_URL,
        "gas_secret": DEFAULT_GAS_SECRET,
        "host": "0.0.0.0",
        "port": 8080,
        "local_dir": "data_local",
        "flush_interval": 3.0,
        "allow_local_fallback": False,
        "web_enabled": True,
        "sms_token": "",          # jeton de la passerelle SMS (APK) : vide = SMS désactivés
        "otp_channel": "auto",    # auto | app | sms | both
        "sms_template": "",       # ex. "DnK : code {code} valable {minutes} min"
        "sms_max_per_hour": 100,  # plafond anti-abus (coût des SMS)
        "enforce_verified": False,  # True : AUTH refusé sans numéro vérifié par OTP
        "message_retention_days": 30,   # messages en attente d'un APK hors ligne : effacés après N jours
        "retention_days": 7,      # Drive = transit : fichiers/statuts/appels/messages en attente effacés après N jours
        "otp_per_day": 10,        # seul garde-fou : nombre de codes OTP par numéro et par jour
        "web_session_days": 30,   # durée de liaison d'un navigateur (QR ou code)
    }
    here = os.path.dirname(os.path.abspath(__file__))
    base = os.path.splitext(os.path.basename(__file__))[0]
    candidates = [os.environ.get("DNK_CONF") or "", "dnk_server.conf", os.path.join(here, "dnk_server.conf"),
                  os.path.join(here, base + ".conf")]   # marche aussi si le fichier est renommé (msg.py -> msg.conf)
    path = next((c for c in candidates if c and os.path.isfile(c)), "")
    if path:
        log.info("Configuration lue : %s", path)
        try:
            with open(path, "r", encoding="utf-8") as f:
                conf.update(json.load(f))
        except Exception as e:
            log.error("Fichier de configuration illisible (%s) : %s", path, e)
    env_map = {
        "DNK_GAS_URL": "gas_url", "DNK_GAS_SECRET": "gas_secret", "DNK_HOST": "host",
        "DNK_PORT": "port", "DNK_LOCAL_DIR": "local_dir", "DNK_FLUSH": "flush_interval",
        "DNK_SMS_TOKEN": "sms_token", "DNK_OTP_CHANNEL": "otp_channel",
    }
    for env, key in env_map.items():
        if os.environ.get(env):
            conf[key] = os.environ[env]
    if os.environ.get("PORT") and not os.environ.get("DNK_PORT"):   # Render, Railway, Koyeb, Fly, Heroku…
        conf["port"] = os.environ["PORT"]
        if conf.get("host") in ("127.0.0.1", "localhost"):
            conf["host"] = "0.0.0.0"
    if os.environ.get("DNK_MESSAGE_RETENTION_DAYS"):
        conf["message_retention_days"] = float(os.environ["DNK_MESSAGE_RETENTION_DAYS"])
    if os.environ.get("DNK_RETENTION_DAYS"):
        conf["retention_days"] = float(os.environ["DNK_RETENTION_DAYS"])
    if os.environ.get("DNK_ALLOW_LOCAL_FALLBACK") == "1":
        conf["allow_local_fallback"] = True
    if os.environ.get("DNK_ENFORCE_VERIFIED") == "1":
        conf["enforce_verified"] = True
    if os.environ.get("DNK_WEB") == "0":
        conf["web_enabled"] = False
    conf["port"] = int(conf["port"])
    conf["retention_days"] = float(conf.get("retention_days") or 7)
    conf["message_retention_days"] = float(conf.get("message_retention_days") or 30)
    conf["otp_per_day"] = int(conf.get("otp_per_day") or 10)
    conf["web_session_days"] = float(conf.get("web_session_days") or 30)
    conf["flush_interval"] = float(conf["flush_interval"])
    return conf


CONF = load_conf()
POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="io")


async def run_blocking(fn: Callable, *args):
    return await asyncio.get_running_loop().run_in_executor(POOL, fn, *args)


def now_ms() -> int:
    return int(time.time() * 1000)


def safe_name(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.@+\-]", "_", str(s))[:120] or "_"


def day_of(ts_ms: int) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(ts_ms / 1000.0))


# -----------------------------------------------------------------------------
#  Identité par numéro (même logique que PhoneUtils.formatCongoPhoneNumber)
# -----------------------------------------------------------------------------
def format_congo(raw: str) -> str:
    if not raw:
        return ""
    clean = re.sub(r"[^0-9+]", "", raw).strip()
    if not clean:
        return ""
    digits = clean[1:] if clean.startswith("+") else clean
    if digits.startswith("242"):
        nat = digits[3:]
        if nat.startswith("06") or nat.startswith("05"):
            return "+242" + nat
        if nat.startswith("6") or nat.startswith("5"):
            return "+2420" + nat
        return "+242" + nat if nat else "+242"
    if digits.startswith("06") or digits.startswith("05"):
        return "+242" + digits
    if (digits.startswith("6") or digits.startswith("5")) and 7 <= len(digits) <= 9:
        return "+2420" + digits
    if clean.startswith("+"):
        return clean
    if digits.startswith("6") or digits.startswith("5"):
        return "+2420" + digits
    return "+" + digits if len(digits) >= 8 else clean


def uid_from_phone(phone: str) -> str:
    digits = re.sub(r"[^0-9]", "", format_congo(phone))
    return "user_" + digits


def phone_digits(p: str) -> str:
    return re.sub(r"[^0-9]", "", p or "")


# =============================================================================
#  CLIENT GAS (configuration + jetons)
# =============================================================================
def http_request(method: str, url: str, headers: Optional[dict] = None,
                 body: Optional[bytes] = None, timeout: float = 30.0) -> Tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        try:
            data = e.read()
        except Exception:
            data = b""
        return e.code, data


class GasClient:
    def __init__(self, url: str, secret: str):
        self.url = url
        self.secret = secret
        self.cfg: Optional[dict] = None
        self.fetched_at = 0.0
        self.lock = threading.Lock()
        self.last_error = ""

    def _fetch(self) -> dict:
        q = urllib.parse.urlencode({"action": "config", "secret": self.secret})
        status, body = http_request("GET", self.url + ("&" if "?" in self.url else "?") + q, timeout=40)
        if status != 200:
            raise RuntimeError("GAS HTTP %s : %s" % (status, body[:200]))
        try:
            data = json.loads(body.decode("utf-8"))
        except Exception:
            raise RuntimeError("Réponse GAS invalide (déploiement non public ?) : %r" % body[:120])
        if not data.get("ok"):
            raise RuntimeError("GAS : %s" % data.get("error", "erreur inconnue"))
        return data

    def get(self, force: bool = False) -> dict:
        with self.lock:
            now = time.time()
            stale = self.cfg is None or force or (now - self.fetched_at) > 2700
            if not stale:
                for sec in ("drive", "fcm"):
                    s = (self.cfg or {}).get(sec) or {}
                    exp = s.get("expires_at") or 0
                    if s.get("access_token") and exp and exp / 1000.0 - now < 150:
                        stale = True
            if stale:
                try:
                    self.cfg = self._fetch()
                    self.fetched_at = now
                    self.last_error = ""
                except Exception as e:
                    self.last_error = str(e)
                    if self.cfg is None:
                        raise
                    log.warning("GAS injoignable, ancienne configuration conservée : %s", e)
            return self.cfg  # type: ignore

    def drive(self) -> dict:
        d = self.get().get("drive") or {}
        if d.get("error") or not d.get("access_token"):
            d = (self.get(force=True).get("drive") or {})
        if d.get("error"):
            raise RuntimeError("Drive (GAS) : %s" % d["error"])
        return d

    def fcm(self) -> Optional[dict]:
        try:
            f = self.get().get("fcm") or {}
        except Exception:
            return None
        if f.get("error") or not f.get("enabled") or not f.get("access_token"):
            return None
        return f

    def set_root(self, folder_id: str):
        q = urllib.parse.urlencode({"action": "set_root", "secret": self.secret, "value": folder_id})
        http_request("GET", self.url + ("&" if "?" in self.url else "?") + q, timeout=30)

    def invalidate(self):
        with self.lock:
            self.fetched_at = 0


# =============================================================================
#  BACKENDS DE STOCKAGE (appels bloquants, exécutés dans le pool de threads)
# =============================================================================
class LocalBackend:
    """Même arborescence que Drive, dans un dossier local (tests / secours)."""
    name = "local"

    def __init__(self, root: str):
        self.root = os.path.abspath(root)
        os.makedirs(self.root, exist_ok=True)

    def ensure_root(self) -> str:
        return ""

    def _abs(self, rel: str) -> str:
        p = os.path.abspath(os.path.join(self.root, rel))
        if not p.startswith(self.root):
            raise ValueError("chemin invalide")
        return p

    def find_folder(self, parent: str, name: str) -> Optional[str]:
        rel = os.path.join(parent, name)
        return rel if os.path.isdir(self._abs(rel)) else None

    def ensure_folder(self, parent: str, name: str) -> str:
        rel = os.path.join(parent, name)
        os.makedirs(self._abs(rel), exist_ok=True)
        return rel

    def find_file(self, parent: str, name: str) -> Optional[str]:
        rel = os.path.join(parent, name)
        return rel if os.path.isfile(self._abs(rel)) else None

    def read(self, fid: str) -> bytes:
        with open(self._abs(fid), "rb") as f:
            return f.read()

    def create(self, parent: str, name: str, data: bytes) -> str:
        rel = os.path.join(parent, name)
        self.update(rel, data)
        return rel

    def update(self, fid: str, data: bytes):
        p = self._abs(fid)
        tmp = p + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, p)

    def list_files(self, parent: str) -> List[str]:
        p = self._abs(parent)
        if not os.path.isdir(p):
            return []
        return sorted(n for n in os.listdir(p) if os.path.isfile(os.path.join(p, n)) and not n.endswith(".tmp"))

    def list_meta(self, parent: str) -> List[Tuple[str, int]]:
        p = self._abs(parent)
        if not os.path.isdir(p):
            return []
        return [(n, int(os.path.getmtime(os.path.join(p, n)) * 1000)) for n in sorted(os.listdir(p))
                if os.path.isfile(os.path.join(p, n)) and not n.endswith(".tmp")]

    def list_folders(self, parent: str) -> List[str]:
        p = self._abs(parent)
        if not os.path.isdir(p):
            return []
        return sorted(n for n in os.listdir(p) if os.path.isdir(os.path.join(p, n)))

    def delete(self, parent: str, name: str) -> bool:
        p = self._abs(os.path.join(parent, name))
        if os.path.isfile(p):
            os.remove(p)
            return True
        return False


class DriveBackend:
    """Google Drive API v3 en HTTPS pur (jeton fourni par le GAS)."""
    name = "drive"
    FOLDER = "application/vnd.google-apps.folder"
    API = os.environ.get("DNK_DRIVE_API", "https://www.googleapis.com/drive/v3/files")
    UPLOAD = os.environ.get("DNK_DRIVE_UPLOAD", "https://www.googleapis.com/upload/drive/v3/files")

    def __init__(self, gas: GasClient):
        self.gas = gas
        self.root_id: Optional[str] = None

    def _call(self, method: str, url: str, body: Optional[bytes] = None,
              content_type: Optional[str] = None) -> bytes:
        last = ""
        for attempt in range(6):
            tok = self.gas.drive()["access_token"]
            headers = {"Authorization": "Bearer " + tok}
            if content_type:
                headers["Content-Type"] = content_type
            try:
                status, data = http_request(method, url, headers, body, timeout=60)
            except Exception as e:  # réseau
                last = str(e)
                time.sleep(min(20, 2 ** attempt) + random.random())
                continue
            if status < 300:
                return data
            last = "HTTP %s %s" % (status, data[:200])
            if status == 401:
                self.gas.invalidate()
                continue
            if status in (403, 429, 500, 502, 503, 504):
                if status == 403 and b"rateLimit" not in data and b"userRateLimit" not in data and b"quota" not in data.lower():
                    break  # vrai refus de permission : inutile de réessayer
                time.sleep(min(30, 2 ** attempt) + random.random())
                continue
            break
        raise RuntimeError("Drive : " + last)

    @staticmethod
    def _q(s: str) -> str:
        return s.replace("\\", "\\\\").replace("'", "\\'")

    def _list(self, q: str, fields: str = "files(id,name)") -> List[dict]:
        out: List[dict] = []
        page = ""
        while True:
            params = {"q": q, "fields": "nextPageToken," + fields, "pageSize": "1000",
                      "supportsAllDrives": "true", "includeItemsFromAllDrives": "true"}
            if page:
                params["pageToken"] = page
            data = json.loads(self._call("GET", self.API + "?" + urllib.parse.urlencode(params)))
            out.extend(data.get("files", []))
            page = data.get("nextPageToken", "")
            if not page:
                return out

    def ensure_root(self) -> str:
        d = self.gas.drive()
        rid = d.get("root_folder_id")
        if rid:
            self.root_id = rid
            return rid
        name = d.get("root_folder_name") or "DnKMessenger"
        found = self._list("name='%s' and mimeType='%s' and trashed=false" % (self._q(name), self.FOLDER))
        if found:
            rid = found[0]["id"]
        else:
            meta = json.dumps({"name": name, "mimeType": self.FOLDER}).encode()
            rid = json.loads(self._call("POST", self.API + "?supportsAllDrives=true&fields=id", meta,
                                        "application/json"))["id"]
            log.info("Dossier racine Drive créé : %s", rid)
        try:
            self.gas.set_root(rid)
        except Exception as e:
            log.warning("ROOT_FOLDER_ID non mémorisé dans le GAS : %s", e)
        self.root_id = rid
        return rid

    def find_folder(self, parent: str, name: str) -> Optional[str]:
        r = self._list("name='%s' and '%s' in parents and mimeType='%s' and trashed=false"
                       % (self._q(name), parent, self.FOLDER))
        return r[0]["id"] if r else None

    def ensure_folder(self, parent: str, name: str) -> str:
        fid = self.find_folder(parent, name)
        if fid:
            return fid
        meta = json.dumps({"name": name, "mimeType": self.FOLDER, "parents": [parent]}).encode()
        return json.loads(self._call("POST", self.API + "?supportsAllDrives=true&fields=id", meta,
                                     "application/json"))["id"]

    def find_file(self, parent: str, name: str) -> Optional[str]:
        r = self._list("name='%s' and '%s' in parents and mimeType!='%s' and trashed=false"
                       % (self._q(name), parent, self.FOLDER))
        return r[0]["id"] if r else None

    def read(self, fid: str) -> bytes:
        return self._call("GET", "%s/%s?alt=media&supportsAllDrives=true" % (self.API, fid))

    def create(self, parent: str, name: str, data: bytes) -> str:
        boundary = "dnk" + uuid.uuid4().hex
        meta = json.dumps({"name": name, "parents": [parent]}).encode()
        body = (("--%s\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" % boundary).encode()
                + meta + ("\r\n--%s\r\nContent-Type: application/octet-stream\r\n\r\n" % boundary).encode()
                + data + ("\r\n--%s--" % boundary).encode())
        res = self._call("POST", self.UPLOAD + "?uploadType=multipart&supportsAllDrives=true&fields=id",
                         body, "multipart/related; boundary=" + boundary)
        return json.loads(res)["id"]

    def update(self, fid: str, data: bytes):
        self._call("PATCH", "%s/%s?uploadType=media&supportsAllDrives=true&fields=id" % (self.UPLOAD, fid),
                   data, "application/octet-stream")

    def list_files(self, parent: str) -> List[str]:
        r = self._list("'%s' in parents and mimeType!='%s' and trashed=false" % (parent, self.FOLDER))
        return sorted(x["name"] for x in r)

    def list_meta(self, parent: str) -> List[Tuple[str, int]]:
        r = self._list("'%s' in parents and mimeType!='%s' and trashed=false" % (parent, self.FOLDER),
                       "files(id,name,createdTime)")
        out = []
        for x in r:
            try:
                ts = int(datetime.datetime.strptime(x["createdTime"][:19], "%Y-%m-%dT%H:%M:%S")
                         .replace(tzinfo=datetime.timezone.utc).timestamp() * 1000)
            except Exception:
                ts = now_ms()
            out.append((x["name"], ts))
        return sorted(out)

    def list_folders(self, parent: str) -> List[str]:
        r = self._list("'%s' in parents and mimeType='%s' and trashed=false" % (parent, self.FOLDER))
        return sorted(x["name"] for x in r)

    def delete(self, parent: str, name: str) -> bool:
        fid = self.find_file(parent, name)
        if not fid:
            return False
        self._call("DELETE", "%s/%s?supportsAllDrives=true" % (self.API, fid))
        return True


# =============================================================================
#  STORE : documents JSON en cache + écriture différée + journal anti-perte
# =============================================================================
class Store:
    """
    Chemins logiques : "users/<uid>/messages/2026-11-15.json".
    - Lecture : cache mémoire (chargé depuis le backend à la demande).
    - Écriture : modification en mémoire + journal local immédiat, puis envoi
      groupé vers Drive toutes les N secondes (limite la latence/quotas).
    - Un seul auteur par fichier (le serveur) : pas de conflit d'écriture.
    """

    def __init__(self, backend, journal_path: str, interval: float):
        self.b = backend
        self.interval = interval
        self.cache: Dict[str, dict] = {}
        self.folders: Dict[str, str] = {}
        self.locks: Dict[str, asyncio.Lock] = {}
        self.root_id = ""
        self.flush_lock = asyncio.Lock()
        self.journal_path = journal_path
        self.journal = None
        self.spool_dir = (journal_path + ".spool") if journal_path else None   # None = aucun fichier local
        self.blobs: Dict[str, bytes] = {}
        self.last_flush_ok = time.time()
        self.flush_errors = 0

    # -- utilitaires -----------------------------------------------------------
    def _lock(self, key: str) -> asyncio.Lock:
        lk = self.locks.get(key)
        if lk is None:
            lk = self.locks[key] = asyncio.Lock()
        return lk

    async def init(self):
        self.root_id = await run_blocking(self.b.ensure_root)
        if not self.journal_path:
            return   # mode Drive : rien n'est jamais écrit sur le disque local
        os.makedirs(self.spool_dir, exist_ok=True)
        # blobs en attente (reprise après arrêt brutal)
        for fn in os.listdir(self.spool_dir):
            if fn.endswith(".meta"):
                base = fn[:-5]
                try:
                    with open(os.path.join(self.spool_dir, fn), "r", encoding="utf-8") as f:
                        path = f.read()
                    with open(os.path.join(self.spool_dir, base + ".bin"), "rb") as f:
                        self.blobs[path] = f.read()
                except Exception:
                    pass
        # rejeu du journal
        n = 0
        if os.path.isfile(self.journal_path):
            with open(self.journal_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        await self._apply(json.loads(line), replay=True)
                        n += 1
                    except Exception as e:
                        log.warning("Ligne de journal ignorée : %s", e)
        if n:
            log.info("Journal rejoué : %d opération(s) en attente reprises", n)
        self.journal = open(self.journal_path, "a", encoding="utf-8")

    async def _folder(self, dirpath: str, create: bool = True) -> Optional[str]:
        if dirpath == "":
            return self.root_id
        if dirpath in self.folders:
            return self.folders[dirpath]
        async with self._lock("dir:" + dirpath):
            if dirpath in self.folders:
                return self.folders[dirpath]
            parent_path, _, name = dirpath.rpartition("/")
            parent = await self._folder(parent_path, create)
            if parent is None:
                return None
            fid = await run_blocking(self.b.ensure_folder if create else self.b.find_folder, parent, name)
            if fid:
                self.folders[dirpath] = fid
            return fid

    # -- documents -------------------------------------------------------------
    async def doc(self, path: str, default: Callable[[], Any]) -> dict:
        d = self.cache.get(path)
        if d is not None:
            d["ts"] = time.time()
            return d
        async with self._lock("doc:" + path):
            d = self.cache.get(path)
            if d is not None:
                return d
            dirpath, _, name = path.rpartition("/")
            folder = await self._folder(dirpath)
            fid = await run_blocking(self.b.find_file, folder, name)
            data = None
            if fid:
                raw = await run_blocking(self.b.read, fid)
                try:
                    data = json.loads(raw.decode("utf-8")) if raw else None
                except Exception:
                    log.error("Document corrompu ignoré : %s", path)
            if data is None:
                data = default()
            d = {"data": data, "fid": fid, "folder": folder, "name": name, "dirty": False, "ts": time.time()}
            self.cache[path] = d
            return d

    async def read(self, path: str, default: Callable[[], Any] = dict) -> Any:
        return (await self.doc(path, default))["data"]

    def _mark(self, d: dict):
        d["dirty"] = True

    def _journal(self, op: dict):
        if self.journal:
            self.journal.write(json.dumps(op, ensure_ascii=False, separators=(",", ":")) + "\n")
            self.journal.flush()

    async def _apply(self, op: dict, replay: bool = False):
        kind, path = op["op"], op["path"]
        if kind == "set":
            d = await self.doc(path, lambda: op["data"])
            d["data"] = op["data"]
        elif kind == "append":
            d = await self.doc(path, list)
            lst = d["data"]
            item, key = op["item"], op.get("key")
            if key and item.get(key) is not None and any(x.get(key) == item[key] for x in lst if isinstance(x, dict)):
                return
            lst.append(item)
            mx = op.get("max", 0)
            if mx and len(lst) > mx:
                del lst[: len(lst) - mx]
        elif kind == "setkey":
            d = await self.doc(path, dict)
            d["data"][op["key"]] = op["value"]
        elif kind == "delkey":
            d = await self.doc(path, dict)
            d["data"].pop(op["key"], None)
        else:
            raise ValueError("op inconnue " + str(kind))
        self._mark(d)
        if not replay:
            self._journal(op)

    async def set(self, path: str, data: Any):
        await self._apply({"op": "set", "path": path, "data": data})

    async def append(self, path: str, item: dict, key: Optional[str] = None, max_len: int = 0):
        await self._apply({"op": "append", "path": path, "item": item, "key": key, "max": max_len})

    async def setkey(self, path: str, key: str, value: Any):
        await self._apply({"op": "setkey", "path": path, "key": key, "value": value})

    async def delkey(self, path: str, key: str):
        await self._apply({"op": "delkey", "path": path, "key": key})

    async def list_dir(self, dirpath: str) -> List[str]:
        folder = await self._folder(dirpath, create=False)
        if folder is None:
            return []
        names = await run_blocking(self.b.list_files, folder)
        # inclure les documents créés en mémoire pas encore envoyés
        for p, d in self.cache.items():
            if p.rpartition("/")[0] == dirpath and d["name"] not in names:
                names.append(d["name"])
        return sorted(names)

    async def list_meta(self, dirpath: str) -> List[Tuple[str, int]]:
        folder = await self._folder(dirpath, create=False)
        return await run_blocking(self.b.list_meta, folder) if folder is not None else []

    async def list_subdirs(self, dirpath: str) -> List[str]:
        folder = await self._folder(dirpath, create=False)
        return await run_blocking(self.b.list_folders, folder) if folder is not None else []

    async def delete_file(self, path: str) -> bool:
        """Supprime un document ou un blob (mémoire + backend). Idempotent."""
        self.cache.pop(path, None)
        self.blobs.pop(path, None)
        h = hashlib.sha1(path.encode()).hexdigest()
        for ext in (".bin", ".meta") if self.spool_dir else ():
            try:
                os.remove(os.path.join(self.spool_dir, h + ext))
            except OSError:
                pass
        dirpath, _, name = path.rpartition("/")
        folder = await self._folder(dirpath, create=False)
        if folder is None:
            return False
        try:
            return bool(await run_blocking(self.b.delete, folder, name))
        except Exception as e:
            log.warning("Suppression %s : %s", path, e)
            return False

    # -- blobs (fichiers, avatars) --------------------------------------------
    def put_blob(self, path: str, data: bytes):
        self.blobs[path] = data
        if not self.spool_dir:
            return
        h = hashlib.sha1(path.encode()).hexdigest()
        with open(os.path.join(self.spool_dir, h + ".bin"), "wb") as f:
            f.write(data)
        with open(os.path.join(self.spool_dir, h + ".meta"), "w", encoding="utf-8") as f:
            f.write(path)

    async def get_blob(self, path: str) -> Optional[bytes]:
        if path in self.blobs:
            return self.blobs[path]
        dirpath, _, name = path.rpartition("/")
        folder = await self._folder(dirpath, create=False)
        if folder is None:
            return None
        fid = await run_blocking(self.b.find_file, folder, name)
        return await run_blocking(self.b.read, fid) if fid else None

    # -- envoi groupé ---------------------------------------------------------
    async def flush(self):
        async with self.flush_lock:
            dirty = [(p, d) for p, d in self.cache.items() if d["dirty"]]
            blobs = list(self.blobs.items())
            sem = asyncio.Semaphore(4)

            async def save_doc(p: str, d: dict):
                async with sem:
                    payload = json.dumps(d["data"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                    d["dirty"] = False  # toute modification pendant l'envoi le remettra à True
                    try:
                        if d["fid"]:
                            await run_blocking(self.b.update, d["fid"], payload)
                        else:
                            d["fid"] = await run_blocking(self.b.create, d["folder"], d["name"], payload)
                    except Exception as e:
                        d["dirty"] = True
                        raise RuntimeError("%s : %s" % (p, e))

            async def save_blob(p: str, data: bytes):
                async with sem:
                    dirpath, _, name = p.rpartition("/")
                    folder = await self._folder(dirpath)
                    fid = await run_blocking(self.b.find_file, folder, name)
                    if fid:
                        await run_blocking(self.b.update, fid, data)
                    else:
                        await run_blocking(self.b.create, folder, name, data)
                    self.blobs.pop(p, None)
                    h = hashlib.sha1(p.encode()).hexdigest()
                    for ext in (".bin", ".meta") if self.spool_dir else ():
                        try:
                            os.remove(os.path.join(self.spool_dir, h + ext))
                        except OSError:
                            pass

            results = await asyncio.gather(*[save_doc(p, d) for p, d in dirty],
                                           *[save_blob(p, b) for p, b in blobs], return_exceptions=True)
            errs = [r for r in results if isinstance(r, Exception)]
            if errs:
                self.flush_errors += 1
                log.warning("Écriture Drive : %d échec(s), nouvel essai au prochain cycle (%s)", len(errs), errs[0])
            else:
                self.last_flush_ok = time.time()
                if dirty or blobs:
                    log.info("Drive : %d document(s), %d fichier(s) enregistrés", len(dirty), len(blobs))
            if not any(d["dirty"] for d in self.cache.values()) and not self.blobs and self.journal:
                self.journal.seek(0)
                self.journal.truncate()
                self.journal.flush()
            # éviction des documents propres les plus anciens
            if len(self.cache) > 500:
                clean = sorted((d["ts"], p) for p, d in self.cache.items() if not d["dirty"])
                for _, p in clean[: len(self.cache) - 400]:
                    self.cache.pop(p, None)

    async def flush_loop(self):
        while True:
            await asyncio.sleep(self.interval)
            try:
                await self.flush()
            except Exception as e:
                log.error("flush : %s", e)


# =============================================================================
#  WEBSOCKET (RFC 6455) minimal, stdlib asyncio
# =============================================================================
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_WS = 40 * 1024 * 1024


def unmask(data: bytes, mask: bytes) -> bytes:
    n = len(data)
    if n == 0:
        return data
    m = (mask * (n // 4 + 1))[:n]
    return (int.from_bytes(data, "big") ^ int.from_bytes(m, "big")).to_bytes(n, "big")


def build_frame(opcode: int, payload: bytes) -> bytes:
    ln = len(payload)
    if ln < 126:
        head = struct.pack(">BB", 0x80 | opcode, ln)
    elif ln < 65536:
        head = struct.pack(">BBH", 0x80 | opcode, 126, ln)
    else:
        head = struct.pack(">BBQ", 0x80 | opcode, 127, ln)
    return head + payload


class Conn:
    def __init__(self, reader, writer):
        self.reader = reader
        self.writer = writer
        self.uid: Optional[str] = None
        self.kind = "apk"
        self.role = "user"          # user | sms_gateway
        self.device_id = ""
        self.ip = ""
        self.lock = asyncio.Lock()
        self.alive = True
        self.last_rx = time.time()
        self.id = uuid.uuid4().hex[:8]

    async def _write(self, data: bytes):
        async with self.lock:
            if not self.alive:
                return False
            try:
                self.writer.write(data)
                await asyncio.wait_for(self.writer.drain(), 15)
                return True
            except Exception:
                self.alive = False
                return False

    async def send(self, obj: dict) -> bool:
        return await self._write(build_frame(1, json.dumps(obj, ensure_ascii=False).encode("utf-8")))

    async def send_raw_text(self, text: str) -> bool:
        return await self._write(build_frame(1, text.encode("utf-8")))

    async def ping(self):
        return await self._write(build_frame(9, b""))

    async def close(self, code: int = 1000):
        if self.alive:
            await self._write(build_frame(8, struct.pack(">H", code)))
        self.alive = False
        try:
            self.writer.close()
        except Exception:
            pass

    async def read_message(self) -> Optional[str]:
        buf = b""
        while True:
            h = await self.reader.readexactly(2)
            b1, b2 = h[0], h[1]
            fin, op = b1 & 0x80, b1 & 0x0F
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", await self.reader.readexactly(2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", await self.reader.readexactly(8))[0]
            if ln > MAX_WS:
                raise ValueError("message trop volumineux")
            mask = await self.reader.readexactly(4) if (b2 & 0x80) else None
            data = await self.reader.readexactly(ln) if ln else b""
            if mask:
                data = unmask(data, mask)
            self.last_rx = time.time()
            if op == 8:
                return None
            if op == 9:
                await self._write(build_frame(10, data))
                continue
            if op == 10:
                continue
            buf += data
            if len(buf) > MAX_WS:
                raise ValueError("message trop volumineux")
            if fin:
                return buf.decode("utf-8", errors="replace")


# =============================================================================
#  HUB : logique métier
# =============================================================================
HEAVY_KEYS = ("file_base64", "thumbnail_base64", "avatar_base64", "sender_avatar_base64")
CALL_TYPES = ("CALL_OFFER", "CALL_ACCEPT", "CALL_REJECT", "CALL_CANCEL", "CALL_END", "CALL_MISSED", "CALL_BUSY")
RTC_TYPES = ("WEBRTC_OFFER", "WEBRTC_ANSWER", "WEBRTC_ICE_CANDIDATE")
PUSH_TYPES = ("RECEIVE_MESSAGE", "CALL_OFFER", "ADMIN_SYSTEM_MESSAGE")
SYSTEM_ID = "dnk_system"


class Hub:
    def __init__(self, store: Store, gas: Optional[GasClient]):
        self.store = store
        self.gas = gas
        self.conns: Dict[str, Set[Conn]] = {}
        self.users: Dict[str, dict] = {}
        self.fcm_tokens: Dict[str, str] = {}
        self.phone_tail: Dict[str, str] = {}
        self.call_queue: Dict[str, List[Tuple[float, dict]]] = {}
        self.calls: Dict[str, dict] = {}
        self.otps: Dict[str, dict] = {}
        self.otp_proofs: Dict[str, Tuple[str, float]] = {}
        self.web_sessions: Dict[str, Tuple[str, float]] = {}
        self.otp_requests: Dict[str, List[float]] = {}
        self.fcm_warned = 0.0
        self.counter = 0
        self.last_purge: dict = {}
        self.fcm_last: dict = {}
        self.pending_known: Set[str] = set()
        self.call_handlers: Dict[Tuple[str, str], str] = {}
        self.qr: Dict[str, dict] = {}

    # ---- démarrage ----------------------------------------------------------
    async def load(self):
        self.users = await self.store.read("index/users.json", dict)
        self.fcm_tokens = await self.store.read("index/fcm_tokens.json", dict)
        for h, v in list((await self.store.read("index/web_sessions.json", dict)).items()):
            if isinstance(v, list) and len(v) == 2 and v[1] > time.time():
                self.web_sessions[h] = (v[0], v[1])
        for uid, u in self.users.items():
            self._index_phone(uid, u.get("phone", ""))
        log.info("Index chargé : %d utilisateur(s), %d jeton(s) FCM", len(self.users), len(self.fcm_tokens))

    @staticmethod
    def _tok_hash(token: str) -> str:
        return hashlib.sha256(str(token or "").encode()).hexdigest()

    async def create_web_session(self, uid: str) -> str:
        token = secrets.token_urlsafe(24)
        exp = time.time() + CONF["web_session_days"] * 86400
        h = self._tok_hash(token)
        self.web_sessions[h] = (uid, exp)
        await self.store.setkey("index/web_sessions.json", h, [uid, exp])
        for k in [k for k, (_, e) in self.web_sessions.items() if e < time.time()]:
            self.web_sessions.pop(k, None)
            await self.store.delkey("index/web_sessions.json", k)
        return token

    def check_web_session(self, token: str, uid: str) -> bool:
        v = self.web_sessions.get(self._tok_hash(token))
        return bool(v and v[0] == uid and v[1] > time.time())

    async def drop_web_session(self, token: str):
        h = self._tok_hash(token)
        if self.web_sessions.pop(h, None) is not None:
            await self.store.delkey("index/web_sessions.json", h)

    def _index_phone(self, uid: str, phone: str):
        d = phone_digits(phone) or phone_digits(uid)
        if len(d) >= 8:
            self.phone_tail[d[-8:]] = uid

    def resolve(self, uid: str) -> str:
        if not uid:
            return uid
        if uid in self.users or uid in self.conns:
            return uid
        d = phone_digits(uid)
        if len(d) >= 8 and d[-8:] in self.phone_tail:
            return self.phone_tail[d[-8:]]
        return uid

    def online_ids(self) -> List[str]:
        return [u for u, s in self.conns.items() if any(c.kind != "web" for c in s)]

    # ---- envoi ---------------------------------------------------------------
    def has_apk(self, uid: str) -> bool:
        return any(c.kind != "web" and c.alive for c in self.conns.get(self.resolve(uid), ()))

    async def deliver(self, uid: str, data: dict, kinds: Optional[str] = None, exclude: Optional["Conn"] = None) -> bool:
        """Envoi temps réel aux sessions de l'utilisateur (kinds : None=toutes, "apk", "web").
        True si au moins une session a reçu."""
        uid = self.resolve(uid)
        socks = [c for c in self.conns.get(uid, ())
                 if c is not exclude and (kinds is None or (kinds == "web") == (c.kind == "web"))]
        if not socks:
            return False
        text = json.dumps(data, ensure_ascii=False)
        ok = False
        for c in socks:
            if await c.send_raw_text(text):
                ok = True
            else:
                self.unregister(c)
        return ok

    async def send_to_user(self, uid: str, data: dict, push: bool = False) -> bool:
        delivered = await self.deliver(uid, data)
        if not delivered and push and data.get("type") in PUSH_TYPES:
            asyncio.create_task(self.push_fcm(self.resolve(uid), data))
        return delivered

    async def broadcast(self, data: dict, exclude: Optional[str] = None):
        text = json.dumps(data, ensure_ascii=False)
        for uid, socks in list(self.conns.items()):
            if uid == exclude:
                continue
            for c in list(socks):
                if not await c.send_raw_text(text):
                    self.unregister(c)

    async def presence(self, uid: str, online: bool):
        u = self.users.get(uid, {})
        await self.broadcast({
            "type": "USER_ONLINE" if online else "USER_OFFLINE",
            "user_id": uid, "handle": u.get("handle", ""), "is_online": online,
            "last_seen": now_ms(), "timestamp": now_ms()}, exclude=uid)

    # ---- connexions --------------------------------------------------------------
    def register(self, conn: Conn, uid: str):
        if conn.uid and conn.uid != uid:
            self.unregister(conn, keep_uid=True)
        conn.uid = uid
        self.conns.setdefault(uid, set()).add(conn)

    def unregister(self, conn: Conn, keep_uid: bool = False):
        uid = conn.uid
        if uid and uid in self.conns:
            self.conns[uid].discard(conn)
            if not self.conns[uid]:
                del self.conns[uid]
        if not keep_uid:
            conn.uid = None

    # ---- FCM ---------------------------------------------------------------------
    def fcm_payload(self, data: dict) -> dict:
        out: Dict[str, str] = {}
        for k, v in data.items():
            if k in HEAVY_KEYS or v is None or isinstance(v, (dict, list)):
                continue
            # clés réservées par FCM : "message_type", "from", "notification", préfixes "google"/"gcm" -> HTTP 400
            if k in ("message_type", "from", "notification") or k.startswith(("google", "gcm")):
                continue
            out[k] = str(v)
        if data.get("message_type"):
            out["media_type"] = str(data["message_type"])
        if out.get("type") == "CALL_OFFER":
            out.setdefault("sender_id", out.get("caller_id", ""))
            out.setdefault("caller_name", out.get("sender_name") or out.get("caller_id", ""))
        if out.get("type") == "ADMIN_SYSTEM_MESSAGE":
            out["type"] = "RECEIVE_MESSAGE"
        # limite FCM : 4 Ko de données
        while len(json.dumps(out, ensure_ascii=False).encode()) > 3800 and out.get("content"):
            out["content"] = out["content"][: max(0, len(out["content"]) // 2)]
        return out

    async def push_fcm(self, uid: str, data: dict):
        if not self.gas:
            return
        tok = self.fcm_tokens.get(uid)
        if not tok:
            return
        cfg = await run_blocking(self.gas.fcm)
        if not cfg:
            if time.time() - self.fcm_warned > 300:
                self.fcm_warned = time.time()
                log.info("FCM non activé dans le GAS : aucune notification push envoyée par ce serveur.")
            return
        body = json.dumps({"message": {"token": tok, "data": self.fcm_payload(data),
                                       "android": {"priority": "HIGH"}}}).encode()
        url = "https://fcm.googleapis.com/v1/projects/%s/messages:send" % cfg["project_id"]

        def _send():
            return http_request("POST", url, {"Authorization": "Bearer " + cfg["access_token"],
                                              "Content-Type": "application/json"}, body, timeout=15)
        try:
            status, resp = await run_blocking(_send)
            self.fcm_last = {"at": now_ms(), "status": status, "detail": resp[:300].decode("utf-8", "replace")}
            if status == 200:
                log.info("FCM envoyé à %s", uid)
            elif status == 404 or (status == 400 and (b"UNREGISTERED" in resp or b"not a valid FCM registration token" in resp)):
                log.info("Jeton FCM périmé supprimé pour %s", uid)
                self.fcm_tokens.pop(uid, None)
                await self.store.delkey("index/fcm_tokens.json", uid)
            else:   # config (SENDER_ID_MISMATCH, permission…) ou charge utile : on garde le jeton
                log.warning("FCM HTTP %s pour %s : %s", status, uid, resp[:300])
        except Exception as e:
            log.warning("FCM erreur : %s", e)

    # ---- profils -------------------------------------------------------------------
    async def touch_user(self, uid: str, data: dict):
        u = dict(self.users.get(uid, {}))
        phone = data.get("phone") or data.get("phone_number") or u.get("phone", "")
        first = data.get("first_name") or data.get("prenom") or u.get("prenom", "")
        last = data.get("last_name") or data.get("nom") or u.get("nom", "")
        handle = data.get("handle") or u.get("handle", "")
        name = data.get("name") or u.get("name", "")
        new = dict(u)  # conserve avatar_hash, phone_verified, etc.
        new.update({"phone": phone, "prenom": first, "nom": last, "handle": handle, "name": name,
                    "first_seen": u.get("first_seen", now_ms()), "last_seen": now_ms()})
        changed = any(new[k] != u.get(k) for k in ("phone", "prenom", "nom", "handle", "name")) or not u
        self.users[uid] = new
        self._index_phone(uid, phone)
        if changed:
            await self.store.setkey("index/users.json", uid, new)
            await self.store.set("users/%s/profil/profil.json" % safe_name(uid),
                                 dict(new, user_id=uid))
        av = data.get("avatar_base64") or data.get("sender_avatar_base64")
        if av and isinstance(av, str) and len(av) > 100:
            h = hashlib.sha1(av.encode()).hexdigest()
            if self.users[uid].get("avatar_hash") != h:
                self.users[uid]["avatar_hash"] = h
                self.store.put_blob("users/%s/profil/avatar.b64" % safe_name(uid), av.encode())
                await self.store.setkey("index/users.json", uid, self.users[uid])

    async def avatar_of(self, uid: str) -> str:
        if not self.users.get(uid, {}).get("avatar_hash"):
            return ""
        b = await self.store.get_blob("users/%s/profil/avatar.b64" % safe_name(uid))
        return b.decode() if b else ""

    async def profile_event(self, uid: str, to: str) -> dict:
        u = self.users.get(uid, {})
        first, last = u.get("prenom", ""), u.get("nom", "")
        return {
            "type": "PROFILE_DISCOVERY_RESPONSE", "sender_id": uid, "user_id": uid, "receiver_id": to,
            "target_id": to, "phone_number": u.get("phone", ""), "phone": u.get("phone", ""),
            "name": u.get("name") or ("%s %s" % (first, last)).strip(), "first_name": first,
            "last_name": last, "handle": u.get("handle", ""),
            "avatar_base64": await self.avatar_of(uid), "timestamp": now_ms()}

    # ---- Drive = transit : on ne garde que ce qui attend un destinataire hors ligne ---------------
    @staticmethod
    def pending_path(uid: str) -> str:
        return "users/%s/index/pending.json" % safe_name(uid)

    async def stash_message(self, ev: dict) -> dict:
        """Prépare un message à mettre en attente (fichier -> dossier de l'expéditeur, horodaté pour la purge)."""
        mid = ev.get("message_id") or uuid.uuid4().hex
        ts = int(ev.get("created_at") or ev.get("timestamp") or now_ms())
        stored = {k: v for k, v in ev.items() if k not in HEAVY_KEYS}
        b64 = ev.get("file_base64")
        if b64 and isinstance(b64, str):
            ref = "users/%s/fichiers/%d_%s_%s" % (safe_name(ev.get("sender_id", "")), ts, safe_name(mid)[:40],
                                                  safe_name(ev.get("file_name") or "fichier"))
            try:
                self.store.put_blob(ref, base64.b64decode(b64))
                stored["file_ref"] = ref
            except Exception:
                log.warning("Fichier base64 invalide pour %s", mid)
        stored["type"] = "RECEIVE_MESSAGE"
        stored["message_id"] = mid
        stored["created_at"] = ts
        stored["queued_at"] = now_ms()
        return stored

    async def queue_pending(self, uid: str, stored: dict, sync_out: bool = False):
        item = dict(stored)
        if sync_out:
            item["type"] = "SYNC_OUTGOING"
            item["sync_out"] = True
        self.pending_known.add(uid)
        await self.store.append(self.pending_path(uid), item, key="message_id", max_len=1000)

    async def drop_pending(self, uid: str, ids) -> bool:
        ids = set(ids)
        if uid not in self.pending_known:
            return False
        path = self.pending_path(uid)
        cur = await self.store.read(path, list)
        new = [x for x in cur if x.get("message_id") not in ids]
        if len(new) == len(cur):
            return False
        await self.store.set(path, new)
        if not new:
            self.pending_known.discard(uid)
        return True

    async def flush_pending(self, conn: "Conn", uid: str):
        """Livre à l'APK ce qui l'attendait. Les messages restent en attente jusqu'à l'accusé de l'APK
        (MESSAGE_DELIVERED) ; les copies de synchronisation (SYNC_OUTGOING) sont retirées après envoi."""
        items = list(await self.store.read(self.pending_path(uid), list))
        if not items:
            return
        self.pending_known.add(uid)
        log.info("Livraison de %d message(s) en attente à %s", len(items), uid)
        sent_sync = set()
        for st in items:
            ev = dict(st)
            ev.pop("queued_at", None)
            ref = ev.get("file_ref")
            if ref and not ev.get("file_base64"):
                b = await self.store.get_blob(ref)
                if b:
                    ev["file_base64"] = base64.b64encode(b).decode()
            if not await conn.send(ev):
                break
            if st.get("sync_out"):
                sent_sync.add(st.get("message_id"))
        if sent_sync:
            await self.drop_pending(uid, sent_sync)

    # ---- purge : au-delà de la rétention, seul le dossier utilisateur + son profil subsistent -------
    async def purge_once(self) -> int:
        cutoff = now_ms() - int(CONF["retention_days"] * 86400000)          # fichiers, statuts, appels
        mcutoff = now_ms() - int(CONF["message_retention_days"] * 86400000)  # messages en attente
        n = 0
        uids = {safe_name(u) for u in self.users} | set(await self.store.list_subdirs("users"))
        for su in sorted(uids):
            base = "users/%s" % su
            for sub in ("fichiers", "statuts", "messages", "appels", "index"):
                try:
                    meta = await self.store.list_meta("%s/%s" % (base, sub))
                except Exception as e:
                    log.warning("Purge %s/%s : %s", base, sub, e)
                    continue
                names = {nm for nm, _ in meta}
                for nm, ts in meta:
                    if nm in ("statuts.json", "journal.json", "pending.json") or sub == "index":
                        continue
                    if ts < (mcutoff if sub == "messages" else cutoff) and await self.store.delete_file("%s/%s/%s" % (base, sub, nm)):
                        n += 1
                p = "%s/statuts/statuts.json" % base
                if "statuts.json" in names and sub == "statuts":
                    lst = await self.store.read(p, list)
                    keep = [x for x in lst if (x.get("created_at") or 0) >= cutoff]
                    if len(keep) != len(lst):
                        await self.store.set(p, keep)
                        n += len(lst) - len(keep)
                p = "%s/appels/journal.json" % base
                if "journal.json" in names and sub == "appels":
                    j = await self.store.read(p, dict)
                    for k in [k for k, r in j.items() if (r.get("started_at") or 0) < cutoff]:
                        await self.store.delkey(p, k)
                        n += 1
                p = self.pending_path(su)
                if "pending.json" in names and sub == "index":
                    lst = await self.store.read(p, list)
                    keep = [x for x in lst if (x.get("queued_at") or x.get("created_at") or 0) >= mcutoff]
                    if len(keep) != len(lst):
                        await self.store.set(p, keep)
                        n += len(lst) - len(keep)
            await asyncio.sleep(0.05)
        self.last_purge = {"at": now_ms(), "deleted": n}
        if n:
            log.info("Purge (> %s j) : %d élément(s) supprimé(s)", CONF["retention_days"], n)
        return n

    async def purge_loop(self):
        await asyncio.sleep(45)
        while True:
            try:
                await self.purge_once()
            except Exception as e:
                log.error("purge : %s", e)
            await asyncio.sleep(6 * 3600)

    def known_account(self, uid: str) -> Optional[str]:
        if uid in self.users:
            return uid
        r = self.resolve(uid)
        return r if r in self.users else None

    async def restore_response(self, requested: str) -> dict:
        actual = self.known_account(requested)
        profile: Dict[str, Any] = {"user_id": requested}
        events: List[dict] = []
        if actual:
            u = self.users[actual]
            profile = {"user_id": actual, "nom": u.get("nom", ""), "prenom": u.get("prenom", ""),
                       "handle": u.get("handle", ""), "phone": u.get("phone", ""),
                       "is_blocked": 0, "block_reason": ""}
            events = []   # Drive = transit : aucun historique côté serveur (les messages en attente arrivent à l'AUTH)
        return {"type": "ACCOUNT_RESTORE_RESPONSE", "target_user_id": requested,
                "user_id": actual or requested, "is_blocked": False, "block_reason": "",
                "profile": profile, "events_count": len(events), "events": events,
                "timestamp": now_ms()}

    # ---- appels -------------------------------------------------------------------------
    async def deliver_call(self, uid: str, data: dict, cid: str) -> bool:
        """Signalisation d'un appel en cours : uniquement vers l'appareil qui l'a pris (sinon toutes les sessions)."""
        uid = self.resolve(uid)
        hid = self.call_handlers.get((cid, uid)) if cid else None
        if hid:
            text = json.dumps(data, ensure_ascii=False)
            for c in list(self.conns.get(uid, ())):
                if c.id == hid:
                    return await c.send_raw_text(text)
        return await self.deliver(uid, data)

    async def log_call(self, call_id: str, data: dict, status: str, origin: str = ""):
        if not call_id:
            return
        rec = self.calls.get(call_id)
        if rec is None:
            if data.get("type") != "CALL_OFFER":
                return
            members = [m for m in (data.get("member_ids") or "").split(",") if m] if data.get("is_group") else []
            parts = {data.get("caller_id")} | ({data.get("receiver_id")} if not data.get("is_group") else set(members))
            rec = {"call_id": call_id, "caller_id": data.get("caller_id"), "receiver_id": data.get("receiver_id"),
                   "call_type": data.get("call_type", "VOICE"), "is_group": bool(data.get("is_group")),
                   "started_at": now_ms(), "participants": [p for p in parts if p], "origin": origin}
            self.calls[call_id] = rec
        rec["status"] = status
        rec["updated_at"] = now_ms()
        if status in ("ended", "accepted") and "answered_at" not in rec and status == "accepted":
            rec["answered_at"] = now_ms()
        if status == "ended" and rec.get("answered_at"):
            rec["duration_s"] = int((now_ms() - rec["answered_at"]) / 1000)
        for p in rec["participants"]:
            await self.store.setkey("users/%s/appels/journal.json" % safe_name(p), call_id, rec)
            # synchro du journal d'appels : le web de chaque participant ; l'APK de l'appelant si l'appel vient du web
            sync = dict(rec, type="CALL_LOG_SYNC", user_id=p)
            await self.deliver(p, sync, kinds="web")
            if rec.get("origin") == "web" and p == rec.get("caller_id"):
                await self.deliver(p, sync, kinds="apk")
        if len(self.calls) > 2000:
            for k in list(self.calls)[:500]:
                self.calls.pop(k, None)

    def queue_call_packet(self, uid: str, data: dict):
        q = self.call_queue.setdefault(uid, [])
        q.append((time.time(), data))
        del q[:-80]

    async def flush_call_queue(self, conn: Conn, uid: str):
        q = self.call_queue.pop(uid, [])
        fresh = [d for t, d in q if time.time() - t < 60]
        if any(d.get("type") == "CALL_OFFER" for d in fresh):
            for d in fresh:
                await conn.send(d)


# =============================================================================
#  PWA : manifeste + service worker + icônes (générées sans dépendance)
# =============================================================================
APP_NAME = "DnK Messenger"


def build_manifest() -> str:
    return json.dumps({
        "id": "/", "name": APP_NAME, "short_name": "DnK Messenger",
        "description": "Messagerie DnKCO Transport — version web",
        "start_url": "/", "scope": "/", "display": "standalone", "orientation": "any",
        "background_color": "#F7F9FF", "theme_color": "#001D36", "lang": "fr",
        "categories": ["social", "business"],
        "icons": [
            {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
            {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
            {"src": "/icon-maskable.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
    }, ensure_ascii=False)


SW_JS = r"""/* DnK Messenger — service worker (généré par le serveur) */
const VERSION = '__VERSION__';
const CACHE = 'dnk-shell-' + VERSION;
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k.indexOf('dnk-shell-') === 0 && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  /* Jamais de cache pour le temps réel ni l'état du serveur */
  if (u.origin !== location.origin || u.pathname.indexOf('/ws') === 0 || u.pathname === '/health' || u.pathname.indexOf('/api') === 0) return;
  if (r.mode === 'navigate') {
    /* Réseau d'abord (toujours la dernière version), coquille en cache si hors ligne */
    e.respondWith(
      fetch(r).then((res) => { const cp = res.clone(); caches.open(CACHE).then((c) => c.put('/', cp)); return res; })
        .catch(() => caches.match('/'))
    );
    return;
  }
  e.respondWith(
    caches.match(r).then((hit) => hit || fetch(r).then((res) => {
      if (res.ok) { const cp = res.clone(); caches.open(CACHE).then((c) => c.put(r, cp)); }
      return res;
    }))
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) { if ('focus' in c) return c.focus(); }
      return self.clients.openWindow('/');
    })
  );
});
""".replace("__VERSION__", VERSION)


def _png(width: int, height: int, rows: List[bytes]) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + r for r in rows)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def make_icon(size: int, maskable: bool = False) -> bytes:
    """Icône : fond bleu nuit + bulle de discussion claire (couleurs de l'APK)."""
    bg, fg = (0x00, 0x1D, 0x36), (0xD3, 0xE4, 0xFF)
    # bulle (coordonnées relatives) ; zone de sécurité respectée pour le mode « maskable »
    x0, x1, y0, y1, rad = 0.25, 0.75, 0.29, 0.62, 0.07
    tri = ((0.33, 0.60), (0.33, 0.76), (0.50, 0.60))
    corner = 0.0 if maskable else 0.22
    ss = 2

    def in_bubble(x: float, y: float) -> bool:
        if x0 <= x <= x1 and y0 <= y <= y1:
            cx = min(max(x, x0 + rad), x1 - rad)
            cy = min(max(y, y0 + rad), y1 - rad)
            if (x - cx) ** 2 + (y - cy) ** 2 <= rad * rad:
                return True
            return x0 + rad <= x <= x1 - rad or y0 + rad <= y <= y1 - rad
        (ax, ay), (bx, by), (cx2, cy2) = tri
        d1 = (x - bx) * (ay - by) - (ax - bx) * (y - by)
        d2 = (x - cx2) * (by - cy2) - (bx - cx2) * (y - cy2)
        d3 = (x - ax) * (cy2 - ay) - (cx2 - ax) * (y - ay)
        neg = d1 < 0 or d2 < 0 or d3 < 0
        pos = d1 > 0 or d2 > 0 or d3 > 0
        return not (neg and pos)

    def in_card(x: float, y: float) -> bool:
        if corner == 0.0:
            return True
        cx = min(max(x, corner), 1 - corner)
        cy = min(max(y, corner), 1 - corner)
        return (x - cx) ** 2 + (y - cy) ** 2 <= corner * corner

    rows: List[bytes] = []
    for py in range(size):
        row = bytearray()
        for px in range(size):
            a_card = a_fg = 0
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    if in_card(x, y):
                        a_card += 1
                        if in_bubble(x, y):
                            a_fg += 1
            n = ss * ss
            if a_card == 0:
                row += b"\x00\x00\x00\x00"
                continue
            mix = a_fg / a_card
            r = int(bg[0] * (1 - mix) + fg[0] * mix)
            g = int(bg[1] * (1 - mix) + fg[1] * mix)
            b = int(bg[2] * (1 - mix) + fg[2] * mix)
            row += bytes((r, g, b, int(255 * a_card / n)))
        rows.append(bytes(row))
    return _png(size, size, rows)


ICON_SPECS = {"/icon-192.png": (192, False), "/icon-512.png": (512, False),
              "/icon-maskable.png": (512, True), "/apple-touch-icon.png": (180, True)}
ICON_CACHE: Dict[str, bytes] = {}


def get_icon(path: str) -> bytes:
    if path not in ICON_CACHE:
        size, mask = ICON_SPECS[path]
        ICON_CACHE[path] = make_icon(size, mask)
    return ICON_CACHE[path]


# =============================================================================
#  PAGE WEB EMBARQUÉE (même UI/UX que l'APK : palette Minimal clair/sombre)
# =============================================================================
WEB_HTML = r"""<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#001D36">
<meta name="description" content="DnK Messenger — version web de la messagerie DnKCO Transport">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="DnK Messenger">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>DnK Messenger — Web</title>
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<style>
:root{
  --bg:#F7F9FF;--surface:#FFFFFF;--text:#1A1C1E;--text2:#74777F;--text3:#44474E;
  --primary:#001D36;--onprimary:#FFFFFF;--pc:#D3E4FF;--onpc:#001D36;
  --sv:#E1E2E9;--input:#F1F3F9;--border:#E1E2E9;
  --me:#D3E4FF;--meText:#001D36;--other:#E1E2E9;--otherText:#1A1C1E;
  --green:#10B981;--blue:#3B82F6;--amber:#F59E0B;--red:#BA1A1A;
  --shadow:0 1px 3px rgba(0,0,0,.08),0 4px 14px rgba(0,29,54,.06);
}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]){
    --bg:#0C131D;--surface:#121B27;--text:#E3E8F0;--text2:#8C96A5;--text3:#B4BDCB;
    --primary:#D3E4FF;--onprimary:#001D36;--pc:#00497D;--onpc:#D3E4FF;
    --sv:#1A2636;--input:#1A2636;--border:#243246;
    --me:#00497D;--meText:#E8F1FF;--other:#1A2636;--otherText:#E3E8F0;
    --shadow:0 1px 3px rgba(0,0,0,.4);
  }
}
:root[data-theme="dark"]{
  --bg:#0C131D;--surface:#121B27;--text:#E3E8F0;--text2:#8C96A5;--text3:#B4BDCB;
  --primary:#D3E4FF;--onprimary:#001D36;--pc:#00497D;--onpc:#D3E4FF;
  --sv:#1A2636;--input:#1A2636;--border:#243246;
  --me:#00497D;--meText:#E8F1FF;--other:#1A2636;--otherText:#E3E8F0;
  --shadow:0 1px 3px rgba(0,0,0,.4);
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--text);font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overflow:hidden}
button{font:inherit;color:inherit;cursor:pointer;border:0;background:none}
input,textarea,select{font:inherit;color:var(--text)}
.hide{display:none!important}
.mono{font-variant-numeric:tabular-nums}

/* ---------- connexion ---------- */
#login{height:100%;display:flex;align-items:center;justify-content:center;padding:16px}
.lcard{width:100%;max-width:380px;background:var(--surface);border:1px solid var(--border);border-radius:24px;padding:28px 24px;box-shadow:var(--shadow)}
.logo{width:56px;height:56px;border-radius:16px;background:var(--primary);display:flex;align-items:center;justify-content:center;margin-bottom:16px}
.logo svg{width:30px;height:30px;fill:var(--pc)}
.lcard h1{font-size:22px;margin:0 0 4px}
.lcard p{color:var(--text2);margin:0 0 18px}
.field{width:100%;background:var(--input);border:1px solid transparent;border-radius:14px;padding:13px 14px;outline:0}
.field:focus{border-color:var(--primary)}
.btn{background:var(--primary);color:var(--onprimary);border-radius:14px;padding:13px 18px;font-weight:600;width:100%;margin-top:12px}
.btn:disabled{opacity:.5}
.btn.sec{background:var(--sv);color:var(--text)}
.err{color:var(--red);font-size:13px;margin-top:10px;min-height:18px}
.hint{color:var(--text2);font-size:13px;margin-top:10px}

/* ---------- application ---------- */
#app{height:100%;display:grid;grid-template-columns:380px 1fr}
#side{display:flex;flex-direction:column;background:var(--surface);border-right:1px solid var(--border);min-height:0}
#main{display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--bg)}
.top{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--border);background:var(--surface)}
.top h2{font-size:18px;margin:0;flex:1}
.ib{width:40px;height:40px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;color:var(--text3)}
.ib:hover{background:var(--sv)}
.ib svg{width:22px;height:22px;fill:currentColor}
.dot{width:9px;height:9px;border-radius:50%;background:var(--amber);display:inline-block}
.dot.on{background:var(--green)}
.tabs{display:flex;border-top:1px solid var(--border);background:var(--surface)}
.tab{flex:1;padding:10px 4px 8px;text-align:center;font-size:12px;color:var(--text2);position:relative}
.tab svg{width:22px;height:22px;fill:currentColor;display:block;margin:0 auto 2px}
.tab.on{color:var(--primary);font-weight:700}
.tab .bd{position:absolute;top:4px;left:calc(50% + 6px);background:var(--red);color:#fff;border-radius:9px;font-size:10px;min-width:17px;padding:1px 4px}
#list{flex:1;overflow:auto}
.row{display:flex;gap:12px;padding:11px 14px;align-items:center;cursor:pointer}
.row:hover,.row.on{background:var(--input)}
.av{width:46px;height:46px;border-radius:50%;background:var(--pc);color:var(--onpc);display:flex;align-items:center;justify-content:center;font-weight:700;flex:none;position:relative;overflow:hidden}
.av img{width:100%;height:100%;object-fit:cover}
.av .on{position:absolute;right:1px;bottom:1px;width:12px;height:12px;border-radius:50%;background:var(--green);border:2px solid var(--surface)}
.rb{flex:1;min-width:0}
.rt{display:flex;justify-content:space-between;gap:8px}
.rt b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rt span{color:var(--text2);font-size:12px;flex:none}
.rs{display:flex;justify-content:space-between;gap:8px;color:var(--text2);font-size:13px}
.rs div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ub{background:var(--primary);color:var(--onprimary);border-radius:10px;font-size:11px;min-width:20px;text-align:center;padding:1px 6px;font-weight:700}
.empty{padding:40px 24px;text-align:center;color:var(--text2)}
.fab{position:absolute;right:18px;bottom:78px;width:54px;height:54px;border-radius:18px;background:var(--primary);color:var(--onprimary);display:flex;align-items:center;justify-content:center;box-shadow:var(--shadow)}
.fab svg{width:24px;height:24px;fill:currentColor}
#side{position:relative}

/* ---------- conversation ---------- */
#welcome{margin:auto;text-align:center;color:var(--text2);padding:24px}
#welcome .logo{margin:0 auto 14px}
#chat{display:flex;flex-direction:column;flex:1;min-height:0}
#msgs{flex:1;overflow:auto;padding:14px 12px;display:flex;flex-direction:column;gap:3px}
.day{align-self:center;background:var(--sv);color:var(--text2);font-size:12px;padding:3px 12px;border-radius:12px;margin:10px 0 6px}
.m{max-width:min(78%,560px);padding:7px 11px 5px;border-radius:18px;word-wrap:break-word;overflow-wrap:anywhere;white-space:pre-wrap;position:relative}
.m.me{align-self:flex-end;background:var(--me);color:var(--meText);border-bottom-right-radius:5px}
.m.ot{align-self:flex-start;background:var(--other);color:var(--otherText);border-bottom-left-radius:5px}
.m .who{font-size:12px;font-weight:700;color:var(--blue);margin-bottom:2px}
.m .meta{font-size:11px;opacity:.7;text-align:right;margin-top:2px;white-space:nowrap}
.m .tk.read{color:var(--blue);opacity:1}
.m img.pic{max-width:100%;max-height:320px;border-radius:12px;display:block;margin-bottom:4px;cursor:pointer}
.m .file{display:flex;gap:8px;align-items:center;background:rgba(0,0,0,.06);border-radius:12px;padding:8px 10px;margin-bottom:4px}
.m audio{max-width:240px;height:36px}
.m.sys{align-self:center;background:var(--sv);color:var(--text2);font-size:13px}
#more{align-self:center;background:var(--sv);color:var(--text3);border-radius:14px;padding:6px 14px;font-size:13px;margin-bottom:8px}
.comp{display:flex;gap:8px;align-items:flex-end;padding:10px 12px calc(10px + env(safe-area-inset-bottom));background:var(--surface);border-top:1px solid var(--border)}
.comp textarea{flex:1;resize:none;max-height:140px;background:var(--input);border:0;border-radius:22px;padding:11px 16px;outline:0}
.send{width:44px;height:44px;border-radius:50%;background:var(--primary);color:var(--onprimary);display:flex;align-items:center;justify-content:center;flex:none}
.send svg{width:22px;height:22px;fill:currentColor}
#typing{height:18px;padding:0 16px;font-size:12px;color:var(--text2)}
.back{display:none}

/* ---------- fenêtres ---------- */
.modal{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;z-index:50}
.sheet{background:var(--surface);width:100%;max-width:460px;border-radius:24px 24px 0 0;padding:18px;max-height:88%;overflow:auto}
@media(min-width:700px){.modal{align-items:center}.sheet{border-radius:24px}}
.sheet h3{margin:0 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.chip{background:var(--pc);color:var(--onpc);border-radius:14px;padding:4px 10px;font-size:13px}

/* ---------- appel ---------- */
#call{position:fixed;inset:0;background:#0C131D;color:#fff;z-index:100;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}
#call video#rv{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000}
#call video#lv{position:absolute;right:14px;top:14px;width:110px;height:150px;object-fit:cover;border-radius:14px;background:#222;border:2px solid rgba(255,255,255,.4);z-index:2}
#call .cinfo{position:relative;z-index:2;text-align:center;text-shadow:0 1px 6px rgba(0,0,0,.6)}
#call .cinfo .av{width:96px;height:96px;font-size:36px;margin:0 auto 12px}
#call .cname{font-size:24px;font-weight:700}
#call .cst{opacity:.85;margin-top:4px}
.cbtns{position:relative;z-index:2;display:flex;gap:18px;margin-top:20px}
.cb{width:62px;height:62px;border-radius:50%;background:rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center}
.cb svg{width:28px;height:28px;fill:#fff}
.cb.red{background:var(--red)}.cb.grn{background:var(--green)}.cb.off{background:#fff}.cb.off svg{fill:#000}
#toast{position:fixed;left:50%;bottom:90px;transform:translateX(-50%);background:var(--primary);color:var(--onprimary);padding:10px 16px;border-radius:14px;z-index:200;box-shadow:var(--shadow);max-width:90%}
#viewer{position:fixed;inset:0;background:rgba(0,0,0,.92);z-index:150;display:flex;align-items:center;justify-content:center}
#viewer img{max-width:96%;max-height:92%}
.stbg{border-radius:16px;padding:22px;min-height:180px;display:flex;align-items:center;justify-content:center;text-align:center;font-size:22px;font-weight:700;color:#fff;margin:10px 0;word-break:break-word}

@media(max-width:820px){
  #app{grid-template-columns:1fr}
  #main{display:none}
  #app.chatting #side{display:none}
  #app.chatting #main{display:flex}
  .back{display:inline-flex}
  .fab{bottom:76px}
}

.seg{display:flex;background:var(--input);border-radius:12px;padding:3px;margin:0 0 14px}
.seg button{flex:1;border:0;background:none;color:var(--text2);padding:9px;border-radius:10px;font-weight:600;cursor:pointer}
.seg button.on{background:var(--surface);color:var(--text);box-shadow:var(--shadow)}
.qrbox{background:#fff;border-radius:16px;padding:8px;display:flex;justify-content:center;position:relative;margin-bottom:10px}
.qrbox canvas{width:240px;height:240px;max-width:100%}
#banner{padding:7px 14px;font-size:12px;background:var(--pc);color:var(--onpc)}
#banner.warn{background:#FEF3C7;color:#78350F}
.stp{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 10px}
.stp button{border:1px solid var(--border);background:var(--input);color:var(--text);padding:7px 12px;border-radius:18px;cursor:pointer}
.stp button.on{background:var(--primary);color:var(--onprimary)}
.stbg video,.stbg audio{max-width:100%;border-radius:16px}
</style>
</head>
<body>

<!-- ===================== CONNEXION ===================== -->
<div id="login">
  <div class="lcard">
    <div class="logo"><svg viewBox="0 0 64 64"><path d="M14 16h36v26H31l-9 9v-9h-8z"/></svg></div>
    <h1>DnK Messenger</h1>
    <p id="lsub">Version web — liez ce navigateur à votre compte DnK Messenger.</p>
    <div id="ltabs" class="seg"><button id="tQr" class="on">Code QR</button><button id="tPh">Numéro</button></div>
    <div id="lq">
      <div class="qrbox"><canvas id="qr" width="480" height="480"></canvas></div>
      <div class="hint">Sur votre téléphone : ouvrez DnK Messenger → Paramètres → <b>Lier un appareil web</b>, puis scannez ce code.</div>
    </div>
    <div id="l1" class="hide">
      <input id="phone" class="field" type="tel" inputmode="tel" autocomplete="tel" placeholder="Numéro (ex. 06 123 45 67)">
      <button id="bSend" class="btn">Recevoir le code</button>
      <div class="hint">Un code à 6 chiffres vous sera envoyé par SMS ou dans l'application DnK Messenger de votre téléphone.</div>
    </div>
    <div id="l2" class="hide">
      <input id="code" class="field mono" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="Code à 6 chiffres">
      <button id="bVerify" class="btn">Se connecter</button>
      <button id="bBack" class="btn sec">Changer de numéro</button>
    </div>
    <div id="lerr" class="err"></div>
  </div>
</div>

<!-- ===================== APPLICATION ===================== -->
<div id="app" class="hide">
  <aside id="side">
    <div class="top">
      <div class="av" id="meAv" style="width:38px;height:38px;font-size:15px"></div>
      <h2 id="sideTitle">Discussions</h2>
      <span class="dot" id="conn" title="Connexion"></span>
      <button class="ib" id="bTheme" title="Thème"><svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9c0-.5 0-.9-.1-1.3A5.5 5.5 0 0 1 12 3z"/></svg></button>
    </div>
    <div id="banner" class="hide"></div>
    <div id="list"></div>
    <button class="fab" id="fab" title="Nouveau"><svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z"/></svg></button>
    <nav class="tabs">
      <button class="tab on" data-t="chats"><svg viewBox="0 0 24 24"><path d="M4 4h16v12H8l-4 4z"/></svg>Discussions<span class="bd hide" id="bdChats"></span></button>
      <button class="tab" data-t="status"><svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 4a6 6 0 1 1-6 6 6 6 0 0 1 6-6z"/></svg>Statuts</button>
      <button class="tab" data-t="calls"><svg viewBox="0 0 24 24"><path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11.4 11.4 0 0 0 .57 3.6 1 1 0 0 1-.25 1z"/></svg>Appels</button>
      <button class="tab" data-t="me"><svg viewBox="0 0 24 24"><path d="M12 12a4.5 4.5 0 1 0-4.5-4.5A4.5 4.5 0 0 0 12 12zm0 2c-3 0-9 1.5-9 4.5V21h18v-2.5c0-3-6-4.5-9-4.5z"/></svg>Profil</button>
    </nav>
  </aside>

  <section id="main">
    <div id="welcome">
      <div class="logo"><svg viewBox="0 0 64 64"><path d="M14 16h36v26H31l-9 9v-9h-8z"/></svg></div>
      <h2 style="margin:0 0 6px;color:var(--text)">DnK Messenger Web</h2>
      <div>Sélectionnez une discussion ou démarrez-en une nouvelle.<br>Vos données sont synchronisées avec l'application.</div>
    </div>
    <div id="chat" class="hide">
      <div class="top">
        <button class="ib back" id="bBackChat"><svg viewBox="0 0 24 24"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z"/></svg></button>
        <div class="av" id="chAv"></div>
        <div style="flex:1;min-width:0"><b id="chName" style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></b><span id="chSub" style="font-size:12px;color:var(--text2)"></span></div>
        <button class="ib" id="bVoice" title="Appel vocal"><svg viewBox="0 0 24 24"><path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11.4 11.4 0 0 0 .57 3.6 1 1 0 0 1-.25 1z"/></svg></button>
        <button class="ib" id="bVideo" title="Appel vidéo"><svg viewBox="0 0 24 24"><path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11z"/></svg></button>
      </div>
      <div id="msgs"></div>
      <div id="typing"></div>
      <div class="comp">
        <input type="file" id="file" class="hide">
        <button class="ib" id="bAttach" title="Joindre"><svg viewBox="0 0 24 24"><path d="M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6H10v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6z"/></svg></button>
        <textarea id="txt" rows="1" placeholder="Message"></textarea>
        <button class="ib" id="bMic" title="Message vocal"><svg viewBox="0 0 24 24"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11z"/></svg></button>
        <button class="send" id="bSendMsg"><svg viewBox="0 0 24 24"><path d="M2 21l21-9L2 3v7l15 2-15 2z"/></svg></button>
      </div>
    </div>
  </section>
</div>

<!-- ===================== APPEL ===================== -->
<div id="call" class="hide">
  <video id="rv" autoplay playsinline></video>
  <video id="lv" autoplay playsinline muted></video>
  <div class="cinfo"><div class="av" id="cAv"></div><div class="cname" id="cName"></div><div class="cst" id="cSt"></div></div>
  <div class="cbtns" id="cBtns"></div>
</div>

<div id="modal" class="modal hide"><div class="sheet" id="sheet"></div></div>
<div id="viewer" class="hide"><img id="vimg" alt=""></div>
<div id="toast" class="hide"></div>
<audio id="ring" loop class="hide"></audio>

<script>
(function(){
'use strict';

/* =========================== utilitaires =========================== */
function $(id){return document.getElementById(id);}
function h(tag,attrs,kids){
  var e=document.createElement(tag);
  if(attrs){for(var k in attrs){
    if(k==='class')e.className=attrs[k];
    else if(k==='text')e.textContent=attrs[k];
    else if(k.indexOf('on')===0)e.addEventListener(k.slice(2),attrs[k]);
    else e.setAttribute(k,attrs[k]);
  }}
  (kids||[]).forEach(function(c){if(c)e.appendChild(typeof c==='string'?document.createTextNode(c):c);});
  return e;
}
function show(el,on){el.classList.toggle('hide',!on);}
function uuid(){
  if(window.crypto&&crypto.randomUUID)return crypto.randomUUID().replace(/-/g,'');
  return 'w'+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
}
function store(k,v){try{if(v===undefined)return localStorage.getItem(k);if(v===null)localStorage.removeItem(k);else localStorage.setItem(k,v);}catch(e){}return null;}
function toast(t){var el=$('toast');el.textContent=t;show(el,true);clearTimeout(toast._t);toast._t=setTimeout(function(){show(el,false);},3200);}
function initials(n){n=(n||'?').replace(/^@/,'').trim();var p=n.split(/\s+/);return ((p[0]||'?')[0]+(p[1]?p[1][0]:'')).toUpperCase();}
function fmtTime(ts){var d=new Date(ts);return d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}
function fmtDay(ts){
  var d=new Date(ts),n=new Date(),y=new Date(Date.now()-864e5);
  if(d.toDateString()===n.toDateString())return "Aujourd'hui";
  if(d.toDateString()===y.toDateString())return 'Hier';
  return d.toLocaleDateString([], {day:'numeric',month:'long',year:'numeric'});
}
function fmtList(ts){
  if(!ts)return '';var d=new Date(ts);
  return d.toDateString()===new Date().toDateString()?fmtTime(ts):d.toLocaleDateString([], {day:'2-digit',month:'2-digit'});
}
/* Même normalisation que l'APK (PhoneUtils.formatCongoPhoneNumber) */
function formatCongo(raw){
  if(!raw)return '';
  var clean=String(raw).replace(/[^0-9+]/g,'');if(!clean)return '';
  var d=clean.charAt(0)==='+'?clean.slice(1):clean;
  if(d.indexOf('242')===0){
    var n=d.slice(3);
    if(n.indexOf('06')===0||n.indexOf('05')===0)return '+242'+n;
    if(n.charAt(0)==='6'||n.charAt(0)==='5')return '+2420'+n;
    return n?'+242'+n:'+242';
  }
  if(d.indexOf('06')===0||d.indexOf('05')===0)return '+242'+d;
  if((d.charAt(0)==='6'||d.charAt(0)==='5')&&d.length>=7&&d.length<=9)return '+2420'+d;
  if(clean.charAt(0)==='+')return clean;
  if(d.charAt(0)==='6'||d.charAt(0)==='5')return '+2420'+d;
  return d.length>=8?'+'+d:clean;
}
function uidFromPhone(p){return 'user_'+formatCongo(p).replace(/[^0-9]/g,'');}

/* =========================== état =========================== */
var S={
  uid:null,token:null,me:{name:'',phone:'',handle:''},
  ws:null,open:false,authed:false,retry:0,hb:null,
  convs:{},cur:null,msgs:{},loaded:{},reqs:{},rid:0,
  files:{},tab:'chats',statuses:[],calls:[],lookup:{},
  loginPhone:'',typingT:null,
  lastSync:0,phoneOnline:null,syncing:false,lim:{},qrOn:true,qrT:null
};
var isReady=true,readyQ=[];

/* =========================== stockage local (IndexedDB) =========================== */
var DB={db:null,name:'',
  open:function(uid){return new Promise(function(res){
    DB.name='dnk_'+uid;
    try{var r=indexedDB.open(DB.name,1);
      r.onupgradeneeded=function(){r.result.createObjectStore('kv');};
      r.onsuccess=function(){DB.db=r.result;res();};r.onerror=function(){res();};
    }catch(e){res();}});},
  get:function(k){return new Promise(function(res){if(!DB.db)return res(undefined);
    try{var q=DB.db.transaction('kv').objectStore('kv').get(k);q.onsuccess=function(){res(q.result);};q.onerror=function(){res();};}catch(e){res();}});},
  set:function(k,v){if(!DB.db)return;try{DB.db.transaction('kv','readwrite').objectStore('kv').put(v,k);}catch(e){}},
  wipe:function(){try{if(DB.db)DB.db.close();DB.db=null;if(DB.name)indexedDB.deleteDatabase(DB.name);}catch(e){}}
};
var saveT={};
function later(k,fn){clearTimeout(saveT[k]);saveT[k]=setTimeout(fn,350);}
function saveConvs(){later('c',function(){DB.set('convs',S.convs);});}
function saveCalls(){later('l',function(){DB.set('calls',S.calls.slice(0,300));});}
function saveMsgs(key){later('m'+key,function(){DB.set('m:'+key,(S.msgs[key]||[]).slice(-1000));});}
function saveMeta(){DB.set('meta',{lastSync:S.lastSync});}
function loadLocal(){
  isReady=false;
  return DB.open(S.uid).then(function(){return Promise.all([DB.get('convs'),DB.get('calls'),DB.get('meta')]);}).then(function(r){
    S.convs=r[0]||{};S.calls=r[1]||[];S.lastSync=(r[2]||{}).lastSync||0;S.msgs={};
    return Promise.all(Object.keys(S.convs).map(function(k){return DB.get('m:'+k).then(function(v){S.msgs[k]=v||[];});}));
  }).then(function(){isReady=true;var q=readyQ;readyQ=[];q.forEach(onMsg);});
}
function normMsg(m){
  m.created_at=m.created_at||m.timestamp||Date.now();
  if(m.file_base64){var du='data:'+(m.mime_type||'application/octet-stream')+';base64,'+m.file_base64;S.files[m.message_id]=du;DB.set('f:'+m.message_id,du);m.has_file=true;delete m.file_base64;}
  return m;
}
function findMsg(id){for(var k in S.msgs){var l=S.msgs[k];for(var i=0;i<l.length;i++)if(l[i].message_id===id)return l[i];}return null;}

/* =========================== QR code =========================== */
/* =========================== QR code (encodeur minimal, octets, niveau M) =========================== */
var QR=(function(){
  var ECC=[-1,10,16,26,18,24,16,18,22,22,26], BLK=[-1,1,1,1,2,2,4,4,4,5,5];
  function mul(x,y){var z=0;for(var i=7;i>=0;i--){z=(z<<1)^((z>>>7)*0x11D);z^=((y>>>i)&1)*x;}return z&255;}
  function rsDiv(deg){var r=[],i,j;for(i=0;i<deg-1;i++)r.push(0);r.push(1);var root=1;
    for(i=0;i<deg;i++){for(j=0;j<r.length;j++){r[j]=mul(r[j],root);if(j+1<r.length)r[j]^=r[j+1];}root=mul(root,2);}return r;}
  function rsRem(data,div){var r=div.map(function(){return 0;});
    data.forEach(function(b){var f=b^r.shift();r.push(0);div.forEach(function(c,i){r[i]^=mul(c,f);});});return r;}
  function raw(v){var r=(16*v+128)*v+64;if(v>=2){var n=Math.floor(v/7)+2;r-=(25*n-10)*n-55;if(v>=7)r-=36;}return r;}
  function encode(text){
    var bytes=[],u=unescape(encodeURIComponent(text)),i,j;for(i=0;i<u.length;i++)bytes.push(u.charCodeAt(i));
    var ver=1;for(;ver<=10;ver++){var cap=Math.floor(raw(ver)/8)-ECC[ver]*BLK[ver];if(4+(ver>9?16:8)+bytes.length*8<=cap*8)break;}
    if(ver>10)return null;
    var bits=[];function put(v,n){for(var k=n-1;k>=0;k--)bits.push((v>>>k)&1);}
    put(4,4);put(bytes.length,ver>9?16:8);bytes.forEach(function(b){put(b,8);});
    var capBits=(Math.floor(raw(ver)/8)-ECC[ver]*BLK[ver])*8;
    for(i=0;i<4&&bits.length<capBits;i++)bits.push(0);while(bits.length%8)bits.push(0);
    for(var pad=0xEC;bits.length<capBits;pad^=0xEC^0x11)put(pad,8);
    var data=[];for(i=0;i<bits.length;i+=8){var b=0;for(j=0;j<8;j++)b=(b<<1)|bits[i+j];data.push(b);}
    var nb=BLK[ver],el=ECC[ver],rc=Math.floor(raw(ver)/8),ns=nb-rc%nb,sl=Math.floor(rc/nb),blocks=[],k=0,div=rsDiv(el);
    for(i=0;i<nb;i++){var d=data.slice(k,k+sl-el+(i<ns?0:1));k+=d.length;var e=rsRem(d,div);if(i<ns)d.push(0);blocks.push(d.concat(e));}
    var out=[];for(i=0;i<blocks[0].length;i++)blocks.forEach(function(bl,j){if(i!==sl-el||j>=ns)out.push(bl[i]);});
    var size=ver*4+17,m=[],fn=[];for(i=0;i<size;i++){m.push(new Array(size).fill(false));fn.push(new Array(size).fill(false));}
    function set(x,y,v){m[y][x]=v;fn[y][x]=true;}
    for(i=0;i<size;i++){set(6,i,i%2===0);set(i,6,i%2===0);}
    function finder(cx,cy){for(var dy=-4;dy<=4;dy++)for(var dx=-4;dx<=4;dx++){var dist=Math.max(Math.abs(dx),Math.abs(dy)),x=cx+dx,y=cy+dy;if(x>=0&&x<size&&y>=0&&y<size)set(x,y,dist!==2&&dist!==4);}}
    finder(3,3);finder(size-4,3);finder(3,size-4);
    var pos=[];if(ver>1){var na=Math.floor(ver/7)+2,step=Math.ceil((ver*4+4)/(na*2-2))*2;pos=[6];for(var p=size-7;pos.length<na;p-=step)pos.splice(1,0,p);}
    pos.forEach(function(a,ia){pos.forEach(function(b,ib){if((ia===0&&ib===0)||(ia===0&&ib===pos.length-1)||(ia===pos.length-1&&ib===0))return;
      for(var dy=-2;dy<=2;dy++)for(var dx=-2;dx<=2;dx++)set(a+dx,b+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1);});});
    function bit(x,n){return((x>>>n)&1)!==0;}
    function format(mask){var dd=(0<<3)|mask,r=dd;for(var q=0;q<10;q++)r=(r<<1)^((r>>>9)*0x537);var bs=((dd<<10)|r)^0x5412,t;
      for(t=0;t<=5;t++)set(8,t,bit(bs,t));set(8,7,bit(bs,6));set(8,8,bit(bs,7));set(7,8,bit(bs,8));for(t=9;t<15;t++)set(14-t,8,bit(bs,t));
      for(t=0;t<8;t++)set(size-1-t,8,bit(bs,t));for(t=8;t<15;t++)set(8,size-15+t,bit(bs,t));set(8,size-8,true);}
    format(0);
    if(ver>=7){var rr=ver;for(i=0;i<12;i++)rr=(rr<<1)^((rr>>>11)*0x1F25);var vb=(ver<<12)|rr;
      for(i=0;i<18;i++){var bt=bit(vb,i),a=size-11+i%3,b2=Math.floor(i/3);set(a,b2,bt);set(b2,a,bt);}}
    var idx=0;for(var right=size-1;right>=1;right-=2){if(right===6)right=5;
      for(var vert=0;vert<size;vert++)for(j=0;j<2;j++){var x=right-j,up=((right+1)&2)===0,y=up?size-1-vert:vert;
        if(!fn[y][x]&&idx<out.length*8){m[y][x]=bit(out[idx>>>3],7-(idx&7));idx++;}}}
    for(var yy=0;yy<size;yy++)for(var xx=0;xx<size;xx++)if(!fn[yy][xx]&&(xx+yy)%2===0)m[yy][xx]=!m[yy][xx];
    return m;
  }
  function draw(canvas,text){
    var m=encode(text);if(!m)return false;var n=m.length,q=4,sc=Math.floor(canvas.width/(n+q*2)),off=Math.floor((canvas.width-sc*(n+q*2))/2);
    var c=canvas.getContext('2d');c.fillStyle='#fff';c.fillRect(0,0,canvas.width,canvas.height);c.fillStyle='#000';
    for(var y=0;y<n;y++)for(var x=0;x<n;x++)if(m[y][x])c.fillRect(off+(x+q)*sc,off+(y+q)*sc,sc,sc);
    return true;
  }
  return {draw:draw};
})();

function qrStart(){
  if(S.token)return;
  if(S.open)send({type:'QR_LOGIN_START'});else{loginAction=function(){send({type:'QR_LOGIN_START'});};connect();}
}
function showQr(d){
  clearTimeout(S.qrT);
  if(!QR.draw($('qr'),d.payload))return;
  S.qrT=setTimeout(function(){if(S.qrOn&&!S.token)qrStart();},Math.max(10,(d.expires_in||120)-8)*1000);
}
function loginTab(qr){
  S.qrOn=qr;$('tQr').classList.toggle('on',qr);$('tPh').classList.toggle('on',!qr);
  show($('lq'),qr);show($('l1'),!qr);show($('l2'),false);lerr('');
  if(qr)qrStart();else clearTimeout(S.qrT);
}

/* =========================== synchronisation avec l'APK =========================== */
function setBanner(){
  var b=$('banner'),t='',warn=false;
  if(S.phoneOnline===false){t="Téléphone hors ligne — l'historique se mettra à jour à son retour.";warn=true;}
  else if(S.syncing)t='Synchronisation avec votre téléphone…';
  b.textContent=t;b.classList.toggle('warn',warn);show(b,!!t);
}
var syncT=null;
function requestSync(force){
  clearTimeout(syncT);
  syncT=setTimeout(function(){
    if(!S.authed)return;
    S.syncing=true;setBanner();
    send({type:'SYNC_REQUEST',request_id:'sync'+Date.now(),since:force?0:(S.lastSync||0)});
    setTimeout(function(){if(S.syncing){S.syncing=false;setBanner();}},45000);
  },force?0:1200);
}
function stOf(x){return String(x||'sent').toLowerCase();}
function onSnapshot(d){
  (d.conversations||[]).forEach(function(c){
    var k=c.key||c.id;if(!k)return;
    var old=S.convs[k]||{};
    S.convs[k]=Object.assign({},old,{id:k,name:c.name||old.name,is_group:!!c.is_group,
      last_message:c.last_message!==undefined?c.last_message:old.last_message,last_ts:c.last_ts||old.last_ts,
      last_sender:c.last_sender||old.last_sender,unread:c.unread||0,members:c.members||old.members,unread0:0});
    if(!S.msgs[k])S.msgs[k]=[];
  });
  (d.messages||[]).forEach(function(m){
    var k=m.conv_key;if(!k||!m.message_id)return;
    var list=S.msgs[k]=S.msgs[k]||[];
    var mine=!!m.is_from_me;
    var ex=null;for(var i=0;i<list.length;i++)if(list[i].message_id===m.message_id){ex=list[i];break;}
    if(ex){if(mine)ex.status=stOf(m.status);if(m.has_file)ex.has_file=true;return;}
    var n={message_id:m.message_id,conversation_id:k,sender_id:mine?S.uid:(m.sender_id||k),sender_name:m.sender_name||'',
      receiver_id:mine?(m.receiver_id||k):S.uid,message_type:m.message_type||'TEXT',content:m.content||'',created_at:m.created_at,
      status:mine?stOf(m.status):'',file_name:m.file_name,mime_type:m.mime_type,file_size:m.file_size,
      audio_duration_ms:m.audio_duration_ms,has_file:!!m.has_file,sync:true,is_group:!!(S.convs[k]||{}).is_group,
      reply_to_content:m.reply_to_content};
    list.push(n);
  });
  for(var k in S.msgs){S.msgs[k].sort(function(a,b){return (a.created_at||0)-(b.created_at||0);});saveMsgs(k);}
  (d.calls||[]).forEach(upsertCall);S.calls.sort(function(a,b){return (b.started_at||0)-(a.started_at||0);});saveCalls();
  if(d.done){S.syncing=false;S.lastSync=Date.now();saveMeta();setBanner();}
  saveConvs();renderList();
  if(S.cur&&!(S.lim[S.cur]===-1))renderMsgs();
  if(S.tab==='calls')renderCalls();
}
function upsertCall(c){
  if(!c||!c.call_id)return;
  for(var i=0;i<S.calls.length;i++)if(S.calls[i].call_id===c.call_id){S.calls[i]=Object.assign(S.calls[i],c);return;}
  S.calls.push(c);
}
function onCallLog(d){upsertCall(d);S.calls.sort(function(a,b){return (b.started_at||0)-(a.started_at||0);});saveCalls();if(S.tab==='calls')renderCalls();}
function onSyncMedia(d){
  var m=findMsg(d.message_id);if(!m)return;
  var du='data:'+(d.mime_type||m.mime_type||'application/octet-stream')+';base64,'+d.file_base64;
  S.files[m.message_id]=du;DB.set('f:'+m.message_id,du);m._fetching=false;
  if(S.cur)renderMsgs();
}
function onOwn(d){
  var key=convKey(d);if(!key)return;
  var list=S.msgs[key]=S.msgs[key]||[];
  if(list.some(function(m){return m.message_id===d.message_id;}))return;
  var ev=normMsg(Object.assign({},d,{status:'sent'}));
  list.push(ev);touchConv(key,ev,false);saveMsgs(key);saveConvs();
  if(S.cur===key)appendMsg(ev);
  renderList();
}
function onReadSync(d){
  var key=S.convs[d.peer_id]?d.peer_id:(S.convs[d.conversation_id]?d.conversation_id:null);
  if(key&&S.convs[key].unread){S.convs[key].unread=0;saveConvs();renderList();}
}
function onContactProfile(d){
  var id=d.user_id||d.sender_id;if(!id||id===S.uid||!S.convs[id])return;
  var nm=d.name||((d.first_name||'')+' '+(d.last_name||'')).trim();
  if(nm){S.convs[id].name=nm;saveConvs();renderList();if(S.cur===id)$('chName').textContent=nm;}
}

/* =========================== WebSocket =========================== */
function wsUrl(){return (location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws';}
function connect(){
  if(S.ws&&(S.ws.readyState===0||S.ws.readyState===1))return;
  var ws=new WebSocket(wsUrl());S.ws=ws;
  ws.onopen=function(){
    S.open=true;S.retry=0;
    if(S.token&&S.uid)sendAuth();else if(S.qrOn&&!loginAction)send({type:'QR_LOGIN_START'});
    clearInterval(S.hb);S.hb=setInterval(function(){send({type:'PING'});},20000);
    pendingLoginAction();
  };
  ws.onmessage=function(e){var d;try{d=JSON.parse(e.data);}catch(x){return;}if(!isReady){readyQ.push(d);return;}onMsg(d);};
  ws.onclose=function(){
    S.open=false;S.authed=false;clearInterval(S.hb);setConn(false);
    S.retry++;setTimeout(connect,Math.min(10000,800*S.retry));
  };
  ws.onerror=function(){try{ws.close();}catch(e){}};
}
function send(o){if(S.ws&&S.ws.readyState===1){S.ws.send(JSON.stringify(o));return true;}return false;}
function sendAuth(){send({type:'AUTH',user_id:S.uid,client:'web',web_token:S.token,name:S.me.name,timestamp:Date.now()});}
function req(type,payload){
  return new Promise(function(res,rej){
    var id=++S.rid;S.reqs[id]=res;
    var o=payload||{};o.type=type;o.request_id=id;
    if(!send(o)){delete S.reqs[id];rej(new Error('Hors ligne'));return;}
    setTimeout(function(){if(S.reqs[id]){delete S.reqs[id];rej(new Error('Délai dépassé'));}},20000);
  });
}
function setConn(on){var d=$('conn');d.classList.toggle('on',!!on);d.title=on?'Connecté':'Reconnexion…';}

/* =========================== connexion par code =========================== */
var loginAction=null;
function pendingLoginAction(){if(loginAction){var a=loginAction;loginAction=null;a();}}
function lerr(t){$('lerr').textContent=t||'';}
function doLoginRequest(){
  var p=$('phone').value.trim();
  if(p.replace(/[^0-9]/g,'').length<7){lerr('Saisissez un numéro valide.');return;}
  S.loginPhone=p;lerr('');$('bSend').disabled=true;
  var go=function(){send({type:'WEB_LOGIN_REQUEST',phone:p});};
  if(S.open)go();else{loginAction=go;connect();}
}
function doVerify(){
  var c=$('code').value.trim();if(c.length<6){lerr('Saisissez les 6 chiffres.');return;}
  lerr('');$('bVerify').disabled=true;
  send({type:'WEB_LOGIN_VERIFY',phone:S.loginPhone,code:c});
}

/* =========================== réception =========================== */
function onMsg(d){
  if(d.request_id&&S.reqs[d.request_id]){var r=S.reqs[d.request_id];delete S.reqs[d.request_id];r(d);return;}
  switch(d.type){
    case 'WEB_LOGIN_CODE_SENT':
      $('bSend').disabled=false;show($('l1'),false);show($('l2'),true);$('code').focus();
      $('lsub').textContent=(d.channel||'').indexOf('sms')>=0?'Entrez le code reçu par SMS.':'Entrez le code reçu dans votre application DnK Messenger.';break;
    case 'WEB_LOGIN_ERROR':
      $('bSend').disabled=false;$('bVerify').disabled=false;lerr(d.error);break;
    case 'QR_LOGIN_CODE':showQr(d);break;
    case 'QR_LOGIN_ERROR':lerr(d.error);break;
    case 'WEB_LOGIN_OK':
      clearTimeout(S.qrT);
      S.uid=d.user_id;S.token=d.token;S.me=d.profile||S.me;
      store('dnk_uid',S.uid);store('dnk_tok',S.token);store('dnk_me',JSON.stringify(S.me));
      loadLocal().then(sendAuth);break;
    case 'AUTH_SUCCESS':
      S.authed=true;setConn(true);
      if(!$('app').classList.contains('hide')){refreshAll();}else{enterApp();}
      requestSync();
      break;
    case 'DEVICE_STATUS':S.phoneOnline=!!d.phone_online;setBanner();if(d.phone_online&&S.authed)requestSync();break;
    case 'SYNC_SNAPSHOT':onSnapshot(d);break;
    case 'SYNC_UNAVAILABLE':
      if(d.message_id){var fm=findMsg(d.message_id);if(fm)fm._fetching=false;toast('Téléphone hors ligne : média indisponible.');}
      else{S.syncing=false;S.phoneOnline=false;setBanner();}
      break;
    case 'SYNC_MEDIA':onSyncMedia(d);break;
    case 'SYNC_MEDIA_ERROR':{var fm2=findMsg(d.message_id);if(fm2)fm2._fetching=false;toast('Média introuvable sur le téléphone.');break;}
    case 'SYNC_OUTGOING':onOwn(d);break;
    case 'CONVERSATION_READ_SYNC':onReadSync(d);break;
    case 'PROFILE_SYNC':
      S.me=Object.assign(S.me,{name:d.name||S.me.name,phone:d.phone||S.me.phone,handle:d.handle||S.me.handle});
      store('dnk_me',JSON.stringify(S.me));$('meAv').textContent=initials(S.me.name||S.uid);if(S.tab==='me')renderProfile();break;
    case 'PROFILE_DISCOVERY_RESPONSE':case 'UPDATE_PROFILE':case 'PROFILE_CHANGE':case 'PROFILE_UPDATED':case 'USER_UPDATED':case 'SHARE_CONTACT':onContactProfile(d);break;
    case 'CALL_LOG_SYNC':onCallLog(d);break;
    case 'CALL_ANSWERED_ELSEWHERE':if(C&&C.id===d.call_id&&C.dir==='in'&&!C.accepted)endCall(false,'Appel pris sur un autre appareil');break;
    case 'DELETE_STATUS':S.statuses=S.statuses.filter(function(x){return x.status_id!==d.status_id;});if(S.tab==='status')renderStatuses();break;
    case 'AUTH_FAILED':
      if(d.reason==='WEB_SESSION'){logout(true);}break;
    case 'RECEIVE_MESSAGE':case 'ADMIN_SYSTEM_MESSAGE':onIncoming(d);break;
    case 'MESSAGE_SENT':setStatus(d.message_id,'sent');break;
    case 'MESSAGE_DELIVERED':setStatus(d.message_id,'delivered');break;
    case 'MESSAGE_READ':setStatus(d.message_id,'read');break;
    case 'MESSAGE_DELETED':removeMsg(d.message_id);break;
    case 'USER_ONLINE':case 'USER_OFFLINE':presence(d);break;
    case 'TYPING':case 'USER_TYPING':onTyping(d);break;
    case 'NEW_STATUS':onNewStatus(d);break;
    case 'CALL_OFFER':callIncoming(d);break;
    case 'CALL_ACCEPT':callAccepted(d);break;
    case 'WEBRTC_OFFER':callRtcOffer(d);break;
    case 'WEBRTC_ANSWER':callRtcAnswer(d);break;
    case 'WEBRTC_ICE_CANDIDATE':callRtcIce(d);break;
    case 'CALL_REJECT':case 'CALL_BUSY':case 'CALL_CANCEL':case 'CALL_END':case 'CALL_MISSED':callRemoteEnd(d);break;
  }
}

/* =========================== conversations =========================== */
function convKey(ev){
  var rid=ev.receiver_id||'',cid=ev.conversation_id||'';
  if(ev.is_group||rid.indexOf('group_')===0||cid.indexOf('group_')===0)return rid.indexOf('group_')===0?rid:(cid||rid);
  return ev.sender_id===S.uid?ev.receiver_id:ev.sender_id;
}
function convName(c){return c.name||c.id;}
function sortedConvs(){return Object.keys(S.convs).map(function(k){return S.convs[k];}).sort(function(a,b){return (b.last_ts||0)-(a.last_ts||0);});}
function avatarEl(name,online,size){
  var a=h('div',{class:'av',text:initials(name)});
  if(size){a.style.width=size+'px';a.style.height=size+'px';}
  if(online)a.appendChild(h('span',{class:'on'}));
  return a;
}
function loadConvs(){renderList();return Promise.resolve();}
function totalUnread(){var n=0;for(var k in S.convs)n+=(S.convs[k].unread||0);return n;}
function renderList(){
  var box=$('list');box.textContent='';
  var bd=$('bdChats'),u=totalUnread();bd.textContent=u>99?'99+':u;show(bd,u>0&&S.tab!=='chats'?true:u>0);
  if(S.tab==='chats'){
    var items=sortedConvs();
    if(!items.length){box.appendChild(h('div',{class:'empty',text:'Aucune discussion. Appuyez sur + pour en démarrer une.'}));return;}
    items.forEach(function(c){
      var row=h('div',{class:'row'+(S.cur===c.id?' on':''),onclick:function(){openConv(c.id);}},[
        avatarEl(convName(c),c.online),
        h('div',{class:'rb'},[
          h('div',{class:'rt'},[h('b',{text:convName(c)}),h('span',{text:fmtList(c.last_ts)})]),
          h('div',{class:'rs'},[h('div',{text:(c.last_sender===S.uid?'Vous : ':'')+(c.last_message||'')}),c.unread?h('span',{class:'ub',text:c.unread}):null])
        ])]);
      box.appendChild(row);
    });
  }
}
function touchConv(key,ev,incoming){
  var c=S.convs[key]||{id:key,is_group:!!ev.is_group||key.indexOf('group_')===0,unread:0};
  c.last_message=ev.content||('['+(ev.message_type||'TEXT')+']');
  c.last_ts=ev.created_at||ev.timestamp||Date.now();c.last_sender=ev.sender_id;
  if(c.is_group){if(ev.group_name)c.name=ev.group_name;if(ev.member_ids)c.members=ev.member_ids;}
  else if(incoming&&ev.sender_name&&!c.name)c.name=ev.sender_name;
  if(incoming&&S.cur!==key)c.unread=(c.unread||0)+1;
  S.convs[key]=c;
}
function onIncoming(ev){
  var key=convKey(ev);if(!key)return;
  var list=S.msgs[key]=S.msgs[key]||[];
  if(list.some(function(m){return m.message_id===ev.message_id;}))return;
  ev.created_at=ev.created_at||ev.timestamp||Date.now();
  normMsg(ev);list.push(ev);touchConv(key,ev,true);saveMsgs(key);saveConvs();
  send({type:'MESSAGE_DELIVERED',message_id:ev.message_id,sender_id:ev.sender_id,delivered_at:Date.now()});
  if(S.cur===key&&!document.hidden){
    appendMsg(ev);markRead(key,[ev]);
  }else{
    notify(convName(S.convs[key]),ev.content||'[Fichier]');
  }
  renderList();
}
function markRead(key,evs){
  var c=S.convs[key];if(c&&c.unread){c.unread=0;saveConvs();send({type:'CONVERSATION_READ',conversation_id:key,sender_id:key});}
  evs.forEach(function(m){
    if(m.sender_id!==S.uid&&m.sender_id!=='dnk_system')
      send({type:'READ_RECEIPT',message_id:m.message_id,sender_id:m.sender_id,reader_id:S.uid,conversation_id:key});
  });
  renderList();
}
function setStatus(id,st){
  var rank={sending:0,sent:1,delivered:2,read:3};
  for(var k in S.msgs){S.msgs[k].forEach(function(m){
    if(m.message_id===id&&(rank[st]||0)>(rank[m.status||'sent']||0)){m.status=st;saveMsgs(k);var el=document.querySelector('[data-mid="'+id+'"] .tk');if(el)paintTick(el,st);}
  });}
}
function removeMsg(id){for(var k in S.msgs){S.msgs[k]=S.msgs[k].filter(function(m){return m.message_id!==id;});saveMsgs(k);}if(S.cur)renderMsgs();}
function presence(d){
  var c=S.convs[d.user_id];if(c){c.online=d.type==='USER_ONLINE';renderList();if(S.cur===d.user_id)$('chSub').textContent=c.online?'en ligne':'hors ligne';}
}
function onTyping(d){
  var key=d.is_group?d.conversation_id:d.sender_id;if(key!==S.cur)return;
  $('typing').textContent='est en train d\'écrire…';clearTimeout(S.typingT);S.typingT=setTimeout(function(){$('typing').textContent='';},3000);
}

/* =========================== vue conversation =========================== */
function openConv(key){
  S.cur=key;var c=S.convs[key]||{id:key};
  $('app').classList.add('chatting');show($('welcome'),false);show($('chat'),true);
  $('chName').textContent=convName(c);
  var av=$('chAv');av.textContent=initials(convName(c));
  $('chSub').textContent=c.is_group?((c.members||'').split(',').filter(Boolean).length+' membres'):(c.online?'en ligne':'hors ligne');
  show($('bVoice'),!c.is_group);show($('bVideo'),!c.is_group);
  $('typing').textContent='';
  renderMsgs();
  markRead(key,S.msgs[key]||[]);
  renderList();$('txt').focus();
}
function renderMsgs(){
  var box=$('msgs');box.textContent='';
  var all=(S.msgs[S.cur]||[]).slice().sort(function(a,b){return (a.created_at||0)-(b.created_at||0);});
  var lim=S.lim[S.cur]||80,list=all.slice(-lim);
  if(all.length>lim){box.appendChild(h('button',{id:'more',text:'Messages précédents',onclick:function(){S.lim[S.cur]=lim+80;var sh=box.scrollHeight;renderMsgs();box.scrollTop=box.scrollHeight-sh;}}));}
  var last='';
  list.forEach(function(m){var dy=fmtDay(m.created_at);if(dy!==last){box.appendChild(h('div',{class:'day',text:dy}));last=dy;}box.appendChild(msgEl(m));});
  box.scrollTop=box.scrollHeight;
}
function paintTick(el,st){
  el.textContent=st==='sending'?'🕓':(st==='sent'?'✓':'✓✓');
  el.classList.toggle('read',st==='read');
}
function msgEl(m){
  var mine=m.sender_id===S.uid,sys=m.sender_id==='dnk_system';
  var el=h('div',{class:'m '+(sys?'sys':(mine?'me':'ot')),'data-mid':m.message_id});
  var c=S.convs[S.cur]||{};
  if(!mine&&!sys&&c.is_group)el.appendChild(h('div',{class:'who',text:m.sender_name||m.sender_id}));
  var t=(m.message_type||'TEXT').toUpperCase();
  var src=mediaSrc(m);
  if(t==='PHOTO'){
    if(src)el.appendChild(h('img',{class:'pic',src:src,onclick:function(){$('vimg').src=src;show($('viewer'),true);}}));
    else{el.appendChild(h('div',{class:'file',text:'🖼 Photo…'}));ensureMedia(m);}
  }else if(t==='AUDIO'){
    if(src)el.appendChild(h('audio',{controls:'',src:src}));
    else{el.appendChild(h('div',{class:'file',text:'🎤 Message vocal…'}));ensureMedia(m);}
  }else if(t==='DOCUMENT'){
    var a=h('div',{class:'file'},[h('span',{text:'📄 '+(m.file_name||'Document')})]);
    if(src){a.appendChild(h('a',{href:src,download:m.file_name||'fichier',text:'Télécharger',style:'color:var(--blue);margin-left:auto'}));}
    else if(m.file_ref||m.has_file){a.appendChild(h('button',{text:'Charger',style:'color:var(--blue);margin-left:auto',onclick:function(){ensureMedia(m);}}));}
    el.appendChild(a);
  }
  if(m.reply_to_content)el.appendChild(h('div',{class:'file',text:'↩ '+m.reply_to_content}));
  if(m.content)el.appendChild(document.createTextNode(m.content));
  var meta=h('div',{class:'meta'},[document.createTextNode(fmtTime(m.created_at)+(mine?' ':''))]);
  if(mine){var tk=h('span',{class:'tk'});paintTick(tk,m.status||'sent');meta.appendChild(tk);}
  el.appendChild(meta);
  return el;
}
function dataUrl(m){return 'data:'+(m.mime_type||'application/octet-stream')+';base64,'+m.file_base64;}
function mediaSrc(m){return S.files[m.message_id]||(m.file_base64?dataUrl(m):(m.file_ref&&S.files[m.file_ref]))||null;}
function ensureMedia(m){
  if(m._fetching)return;m._fetching=true;
  DB.get('f:'+m.message_id).then(function(v){
    if(v){S.files[m.message_id]=v;m._fetching=false;if(S.cur)renderMsgs();return;}
    if(m.file_ref){
      req('FILE_REQUEST',{file_ref:m.file_ref}).then(function(r){
        m._fetching=false;if(!r.data_base64)return;
        var du='data:'+(m.mime_type||'application/octet-stream')+';base64,'+r.data_base64;
        S.files[m.message_id]=du;DB.set('f:'+m.message_id,du);if(S.cur)renderMsgs();
      }).catch(function(){m._fetching=false;});
    }else if(m.has_file){
      if(!send({type:'SYNC_MEDIA_REQUEST',message_id:m.message_id,conversation_id:m.conversation_id}))m._fetching=false;
      setTimeout(function(){m._fetching=false;},30000);
    }else m._fetching=false;
  });
}
function appendMsg(m){
  var box=$('msgs');var near=box.scrollHeight-box.scrollTop-box.clientHeight<160||m.sender_id===S.uid;
  var prev=box.querySelectorAll('.m');
  var lastM=prev.length?(S.msgs[S.cur]||[]).slice(-2)[0]:null;
  if(!lastM||fmtDay(lastM.created_at)!==fmtDay(m.created_at))box.appendChild(h('div',{class:'day',text:fmtDay(m.created_at)}));
  box.appendChild(msgEl(m));if(near)box.scrollTop=box.scrollHeight;
}

/* =========================== envoi =========================== */
function sendMessage(opts){
  if(!S.cur)return;
  var c=S.convs[S.cur]||{id:S.cur};
  var now=Date.now();
  var m={type:c.is_group?'SEND_GROUP_MESSAGE':'SEND_MESSAGE',message_id:uuid(),conversation_id:S.cur,
    sender_id:S.uid,sender_name:S.me.name||S.uid,receiver_id:S.cur,message_type:opts.type||'TEXT',
    content:opts.content||'',timestamp:now,sender_phone:S.me.phone||'',sender_handle:S.me.handle||'',
    is_ephemeral:false,ephemeral_duration_ms:0,is_view_once:false,is_forwarded:false};
  if(c.is_group){m.is_group=true;m.group_name=c.name||'';m.member_ids=(c.members||'').split(',').filter(Boolean).join(',');}
  if(opts.file){m.file_base64=opts.file.b64;m.file_name=opts.file.name;m.mime_type=opts.file.mime;m.file_size=opts.file.size;}
  if(opts.duration)m.audio_duration_ms=opts.duration;
  var local=Object.assign({},m,{created_at:now,status:'sending'});
  var key=S.cur,list=S.msgs[key]=S.msgs[key]||[];
  if(!send(m)){toast('Hors ligne — message non envoyé');return;}
  normMsg(local);list.push(local);
  touchConv(key,local,false);saveMsgs(key);saveConvs();
  appendMsg(local);renderList();
}
function submitText(){
  var t=$('txt'),v=t.value.trim();if(!v)return;
  sendMessage({content:v});t.value='';t.style.height='auto';
}
function pickFile(f){
  if(!f)return;
  if(f.size>15*1024*1024){toast('Fichier trop volumineux (15 Mo max)');return;}
  var rd=new FileReader();
  rd.onload=function(){
    var b64=String(rd.result).split(',')[1]||'';
    sendMessage({type:/^image\//.test(f.type)?'PHOTO':'DOCUMENT',file:{b64:b64,name:f.name,mime:f.type||'application/octet-stream',size:f.size}});
  };
  rd.readAsDataURL(f);
}
var rec=null;
function toggleRec(){
  if(rec){rec.stop();return;}
  if(!navigator.mediaDevices||!window.MediaRecorder){toast('Enregistrement non pris en charge');return;}
  navigator.mediaDevices.getUserMedia({audio:true}).then(function(stream){
    var chunks=[],t0=Date.now(),mr=new MediaRecorder(stream);
    rec=mr;$('bMic').style.color='var(--red)';
    mr.ondataavailable=function(e){if(e.data.size)chunks.push(e.data);};
    mr.onstop=function(){
      stream.getTracks().forEach(function(t){t.stop();});rec=null;$('bMic').style.color='';
      var blob=new Blob(chunks,{type:mr.mimeType||'audio/webm'});
      var rd=new FileReader();rd.onload=function(){
        sendMessage({type:'AUDIO',duration:Date.now()-t0,file:{b64:String(rd.result).split(',')[1],name:'vocal.webm',mime:blob.type,size:blob.size}});
      };rd.readAsDataURL(blob);
    };
    mr.start();toast('Enregistrement… touchez le micro pour envoyer');
  }).catch(function(){toast('Micro refusé');});
}
function notify(title,body){
  if(!document.hidden)return;
  try{
    if(!('Notification' in window)||Notification.permission!=='granted')return;
    if(S.swReg&&S.swReg.showNotification){S.swReg.showNotification(title,{body:body,icon:'/icon-192.png',badge:'/icon-192.png',tag:'dnk-msg'});}
    else new Notification(title,{body:body,icon:'/icon-192.png'});
  }catch(e){}
}

/* =========================== nouvelle discussion / groupe =========================== */
function openModal(nodes){var s=$('sheet');s.textContent='';nodes.forEach(function(n){s.appendChild(n);});show($('modal'),true);}
function closeModal(){show($('modal'),false);}
function newChatSheet(){
  var inp=h('input',{class:'field',type:'tel',placeholder:'Numéro du contact (ex. 06 123 45 67)'});
  var err=h('div',{class:'err'});
  var go=h('button',{class:'btn',text:'Démarrer la discussion',onclick:function(){
    err.textContent='';
    req('LOOKUP_PHONE',{phone:inp.value}).then(function(r){
      if(!r.found){err.textContent="Ce numéro n'utilise pas encore DnK Messenger.";return;}
      if(r.user_id===S.uid){err.textContent="C'est votre propre numéro.";return;}
      var c=S.convs[r.user_id]||{id:r.user_id,unread:0};c.name=c.name||r.name||r.phone||r.user_id;c.online=r.online;S.convs[r.user_id]=c;S.msgs[r.user_id]=S.msgs[r.user_id]||[];saveConvs();
      closeModal();openConv(r.user_id);
    }).catch(function(e){err.textContent=e.message;});
  }});
  openModal([h('h3',{text:'Nouvelle discussion'}),inp,go,err,
    h('button',{class:'btn sec',text:'Créer un groupe',onclick:newGroupSheet}),
    h('button',{class:'btn sec',text:'Fermer',onclick:closeModal})]);
  setTimeout(function(){inp.focus();},50);
}
function newGroupSheet(){
  var members=[];
  var name=h('input',{class:'field',placeholder:'Nom du groupe'});
  var inp=h('input',{class:'field',type:'tel',placeholder:'Ajouter un membre par numéro',style:'margin-top:10px'});
  var chips=h('div',{class:'chips'});var err=h('div',{class:'err'});
  function paint(){chips.textContent='';members.forEach(function(m){chips.appendChild(h('span',{class:'chip',text:m.name}));});}
  var add=h('button',{class:'btn sec',text:'Ajouter',onclick:function(){
    err.textContent='';
    req('LOOKUP_PHONE',{phone:inp.value}).then(function(r){
      if(!r.found){err.textContent="Numéro inconnu de DnK Messenger.";return;}
      if(r.user_id===S.uid||members.some(function(m){return m.id===r.user_id;}))return;
      members.push({id:r.user_id,name:r.name||r.phone});inp.value='';paint();
    });
  }});
  var create=h('button',{class:'btn',text:'Créer le groupe',onclick:function(){
    if(!name.value.trim()||!members.length){err.textContent='Nom et au moins un membre requis.';return;}
    var gid='group_'+uuid();
    var ids=[S.uid].concat(members.map(function(m){return m.id;}));
    S.convs[gid]={id:gid,is_group:true,name:name.value.trim(),members:ids.join(','),unread:0,last_ts:Date.now(),last_message:'Groupe créé'};
    saveConvs();closeModal();openConv(gid);toast('Envoyez un premier message pour inviter les membres.');
  }});
  openModal([h('h3',{text:'Nouveau groupe'}),name,inp,add,chips,create,err,h('button',{class:'btn sec',text:'Annuler',onclick:closeModal})]);
}

/* =========================== onglets =========================== */
function setTab(t){
  S.tab=t;
  Array.prototype.forEach.call(document.querySelectorAll('.tab'),function(b){b.classList.toggle('on',b.getAttribute('data-t')===t);});
  $('sideTitle').textContent={chats:'Discussions',status:'Statuts',calls:'Appels',me:'Profil'}[t];
  show($('fab'),t==='chats'||t==='status');
  if(t==='chats')renderList();
  else if(t==='status')loadStatuses();
  else if(t==='calls')loadCalls();
  else renderProfile();
}
function loadStatuses(){
  var ids=Object.keys(S.convs).filter(function(k){return !S.convs[k].is_group;});
  req('STATUSES_REQUEST',{author_ids:ids}).then(function(r){S.statuses=r.statuses||[];if(S.tab==='status')renderStatuses();});
}
function onNewStatus(d){
  var st=Object.assign({},d);
  if(st.file_base64){S.files['st:'+st.status_id]='data:'+(st.mime_type||'application/octet-stream')+';base64,'+st.file_base64;st.has_media=true;delete st.file_base64;}
  S.statuses=S.statuses.filter(function(x){return x.status_id!==st.status_id;});S.statuses.push(st);
  if(S.tab==='status')renderStatuses();
}
function renderStatuses(){
  var box=$('list');box.textContent='';
  var live=S.statuses.filter(function(s){return (s.expires_at||0)>Date.now();});
  if(!live.length){box.appendChild(h('div',{class:'empty',text:'Aucun statut actif. Appuyez sur + pour publier.'}));return;}
  var ico={IMAGE:'🖼 Photo',PHOTO:'🖼 Photo',VIDEO:'🎬 Vidéo',AUDIO:'🎤 Audio'};
  live.sort(function(a,b){return b.created_at-a.created_at;}).forEach(function(s){
    var name=s.author_id===S.uid?'Mon statut':((S.convs[s.author_id]||{}).name||s.author_name||s.author_id);
    box.appendChild(h('div',{class:'row',onclick:function(){viewStatus(s,name);}},[
      avatarEl(name),h('div',{class:'rb'},[h('div',{class:'rt'},[h('b',{text:name}),h('span',{text:fmtList(s.created_at)})]),
      h('div',{class:'rs'},[h('div',{text:(ico[s.status_type]||'')+(s.content?(' '+s.content):'')||'Statut'})])])]));
  });
}
function statusMedia(s){
  var k='st:'+s.status_id;
  if(S.files[k])return Promise.resolve(S.files[k]);
  if(!s.file_ref)return Promise.resolve(null);
  return req('FILE_REQUEST',{file_ref:s.file_ref}).then(function(r){
    if(!r.data_base64)return null;
    return (S.files[k]='data:'+(s.mime_type||'application/octet-stream')+';base64,'+r.data_base64);
  }).catch(function(){return null;});
}
function viewStatus(s,name){
  var body=[h('h3',{text:name})],t=String(s.status_type||'TEXT').toUpperCase();
  if(t==='TEXT'||(!s.file_ref&&!s.has_media)){
    var d=h('div',{class:'stbg',text:s.content||''});d.style.background=s.background_color_hex||'#0F766E';body.push(d);
  }else{
    var holder=h('div',{class:'stbg',text:'Chargement…'});holder.style.background='#222';body.push(holder);
    statusMedia(s).then(function(src){
      holder.textContent='';holder.style.padding='0';
      if(!src){holder.textContent='Média indisponible';return;}
      var el=t==='VIDEO'?h('video',{src:src,controls:'',autoplay:'',playsinline:''}):(t==='AUDIO'?h('audio',{src:src,controls:'',autoplay:'',style:'width:100%;margin:30px 0'}):h('img',{src:src,style:'max-width:100%;border-radius:16px'}));
      holder.appendChild(el);
    });
    if(s.content)body.push(h('div',{text:s.content}));
  }
  body.push(h('button',{class:'btn sec',text:'Fermer',onclick:closeModal}));
  openModal(body);
  if(s.author_id!==S.uid)send({type:'STATUS_VIEWED',status_id:s.status_id,author_id:s.author_id,viewer_id:S.uid,timestamp:Date.now()});
}
function readB64(f){return new Promise(function(res,rej){var rd=new FileReader();rd.onload=function(){res(String(rd.result).split(',')[1]||'');};rd.onerror=rej;rd.readAsDataURL(f);});}
function videoThumb(f){
  return new Promise(function(res){
    try{
      var v=document.createElement('video');v.muted=true;v.preload='metadata';v.src=URL.createObjectURL(f);
      v.onloadeddata=function(){v.currentTime=Math.min(0.3,(v.duration||1)/2);};
      v.onseeked=function(){var c=document.createElement('canvas'),w=Math.min(360,v.videoWidth||360);c.width=w;c.height=Math.round(w*(v.videoHeight||270)/(v.videoWidth||360));
        c.getContext('2d').drawImage(v,0,0,c.width,c.height);URL.revokeObjectURL(v.src);res(c.toDataURL('image/jpeg',0.7).split(',')[1]);};
      v.onerror=function(){res('');};setTimeout(function(){res('');},6000);
    }catch(e){res('');}
  });
}
function newStatusSheet(){
  var colors=['#0F766E','#1D4ED8','#7C3AED','#BE123C','#B45309','#334155'],col=colors[0],kind='TEXT',file=null,rec2=null;
  var ta=h('textarea',{class:'field',rows:'3',placeholder:'Écrivez votre statut…'});
  var colRow=h('div',{class:'chips'});
  colors.forEach(function(c){colRow.appendChild(h('span',{class:'chip',text:'   ',style:'background:'+c+';cursor:pointer',onclick:function(){col=c;ta.style.borderColor=c;}}));});
  var fin=h('input',{type:'file',class:'hide'});
  var info=h('div',{class:'hint',text:''});
  var err=h('div',{class:'err'});
  var recBtn=h('button',{class:'btn sec hide',text:'🎤 Enregistrer un audio'});
  var kinds={TEXT:'Texte',IMAGE:'Photo',VIDEO:'Vidéo',AUDIO:'Audio'},btns={};
  var pick=h('button',{class:'btn sec hide',text:'Choisir un fichier',onclick:function(){fin.click();}});
  function setKind(k){
    kind=k;file=null;info.textContent='';err.textContent='';
    for(var x in btns)btns[x].classList.toggle('on',x===k);
    fin.accept=k==='IMAGE'?'image/*':(k==='VIDEO'?'video/*':'audio/*');
    show(colRow,k==='TEXT');show(pick,k!=='TEXT'&&k!=='AUDIO'||k==='AUDIO');show(recBtn,k==='AUDIO');
    ta.placeholder=k==='TEXT'?'Écrivez votre statut…':'Légende (facultatif)';ta.rows=k==='TEXT'?4:2;
  }
  var tabs=h('div',{class:'stp'});
  Object.keys(kinds).forEach(function(k){btns[k]=h('button',{text:kinds[k],onclick:function(){setKind(k);}});tabs.appendChild(btns[k]);});
  fin.onchange=function(){var f=fin.files[0];if(!f)return;
    if(f.size>20*1024*1024){err.textContent='Fichier trop volumineux (20 Mo max).';return;}
    file=f;info.textContent='✔ '+f.name+' ('+Math.round(f.size/1024)+' Ko)';};
  recBtn.onclick=function(){
    if(rec2){rec2.stop();return;}
    if(!navigator.mediaDevices||!window.MediaRecorder){err.textContent='Enregistrement non pris en charge.';return;}
    navigator.mediaDevices.getUserMedia({audio:true}).then(function(stream){
      var chunks=[],mr=new MediaRecorder(stream);rec2=mr;recBtn.textContent='⏹ Arrêter l\'enregistrement';
      mr.ondataavailable=function(e){if(e.data.size)chunks.push(e.data);};
      mr.onstop=function(){stream.getTracks().forEach(function(t){t.stop();});rec2=null;recBtn.textContent='🎤 Réenregistrer';
        var blob=new Blob(chunks,{type:mr.mimeType||'audio/webm'});file=new File([blob],'statut.webm',{type:blob.type});info.textContent='✔ Audio enregistré ('+Math.round(blob.size/1024)+' Ko)';};
      mr.start();
    }).catch(function(){err.textContent='Micro refusé.';});
  };
  var post=h('button',{class:'btn',text:'Publier',onclick:function(){
    var now=Date.now(),sid=uuid();
    var base={type:'POST_STATUS',status_id:sid,author_id:S.uid,author_name:S.me.name,background_color_hex:col,allow_download:false,created_at:now,expires_at:now+864e5};
    if(kind==='TEXT'){
      if(!ta.value.trim()){err.textContent='Texte requis.';return;}
      base.status_type='TEXT';base.content=ta.value.trim();
      send(base);onNewStatus(base);closeModal();toast('Statut publié');return;
    }
    if(!file){err.textContent='Choisissez ou enregistrez un fichier.';return;}
    post.disabled=true;post.textContent='Envoi…';
    Promise.all([readB64(file),kind==='VIDEO'?videoThumb(file):Promise.resolve('')]).then(function(r){
      base.status_type=kind;base.content=ta.value.trim();base.file_base64=r[0];base.file_name=file.name;
      base.mime_type=file.type||(kind==='AUDIO'?'audio/webm':'application/octet-stream');base.file_size=file.size;
      if(r[1])base.thumbnail_base64=r[1];
      if(!send(base)){err.textContent='Hors ligne.';post.disabled=false;post.textContent='Publier';return;}
      onNewStatus(base);closeModal();toast('Statut publié');
    }).catch(function(){err.textContent='Lecture du fichier impossible.';post.disabled=false;post.textContent='Publier';});
  }});
  openModal([h('h3',{text:'Nouveau statut'}),tabs,ta,colRow,pick,recBtn,fin,info,post,err,h('button',{class:'btn sec',text:'Annuler',onclick:function(){if(rec2)rec2.stop();closeModal();}})]);
  setKind('TEXT');
}
function loadCalls(){renderCalls();}
function renderCalls(){
  var box=$('list');box.textContent='';
  if(!S.calls.length){box.appendChild(h('div',{class:'empty',text:"Aucun appel pour l'instant."}));return;}
  var lab={ringing:'Sonnerie',accepted:'Répondu',ended:'Terminé',missed:'Manqué',rejected:'Refusé',cancelled:'Annulé',busy:'Occupé'};
  S.calls.forEach(function(c){
    var out=c.caller_id===S.uid,peer=out?c.receiver_id:c.caller_id,name=(S.convs[peer]||{}).name||peer;
    var st=(out?'↗ ':'↙ ')+(c.call_type==='VIDEO'?'Vidéo':'Vocal')+' · '+(lab[c.status]||c.status)+(c.duration_s?' · '+c.duration_s+' s':'');
    box.appendChild(h('div',{class:'row',onclick:function(){if(!c.is_group&&peer){startCall(peer,name,c.call_type==='VIDEO');}}},[
      avatarEl(name),h('div',{class:'rb'},[h('div',{class:'rt'},[h('b',{text:name}),h('span',{text:fmtList(c.started_at)})]),h('div',{class:'rs'},[h('div',{text:st,style:c.status==='missed'?'color:var(--red)':''})])])]));
  });
}
function renderProfile(){
  var box=$('list');box.textContent='';
  box.appendChild(h('div',{style:'padding:22px 18px'},[
    avatarEl(S.me.name||S.uid,false,72),
    h('h3',{text:S.me.name||'—',style:'margin:12px 0 2px'}),
    h('div',{text:S.me.phone||S.uid,style:'color:var(--text2)'}),
    h('div',{text:S.me.handle||'',style:'color:var(--text2)'}),
    installBtn(),
    h('button',{class:'btn sec',text:'Activer les notifications',onclick:function(){if('Notification' in window)Notification.requestPermission().then(function(p){toast(p==='granted'?'Notifications activées':'Notifications refusées');});}}),
    h('button',{class:'btn sec',text:'Se déconnecter',onclick:function(){logout(false);}}),
    h('button',{class:'btn sec',text:'Synchroniser maintenant',onclick:function(){requestSync(true);toast('Synchronisation demandée');}}),
    h('div',{class:'hint',text:(S.phoneOnline===false?'Téléphone hors ligne. ':'Téléphone connecté. ')+'Le profil (nom, photo) se modifie depuis l\'application sur votre téléphone.'})
  ]));
}

/* =========================== PWA : installation + service worker =========================== */
var deferredInstall=null;
function isStandalone(){return (window.matchMedia&&matchMedia('(display-mode: standalone)').matches)||window.navigator.standalone===true;}
function installBtn(){
  if(isStandalone())return h('div',{class:'hint',text:'Application installée.'});
  var ios=/iphone|ipad|ipod/i.test(navigator.userAgent);
  if(deferredInstall){
    return h('button',{class:'btn',text:"Installer l'application",onclick:function(){
      var p=deferredInstall;deferredInstall=null;p.prompt();
      p.userChoice.then(function(c){toast(c.outcome==='accepted'?'Installation en cours…':'Installation annulée');if(S.tab==='me')renderProfile();});
    }});
  }
  if(ios)return h('div',{class:'hint',text:"Pour installer : touchez Partager puis « Sur l'écran d'accueil »."});
  return h('div',{class:'hint',text:"Installation : menu du navigateur → « Installer l'application » (HTTPS requis)."});
}
window.addEventListener('beforeinstallprompt',function(e){e.preventDefault();deferredInstall=e;if(S.tab==='me'&&!$('app').classList.contains('hide'))renderProfile();});
window.addEventListener('appinstalled',function(){deferredInstall=null;toast('Application installée');if(S.tab==='me')renderProfile();});
function registerSW(){
  if(!('serviceWorker' in navigator))return;
  navigator.serviceWorker.register('/sw.js',{scope:'/'}).then(function(reg){S.swReg=reg;}).catch(function(){});
  navigator.serviceWorker.addEventListener('message',function(e){
    if(e.data&&e.data.type==='OPEN_CONV'&&e.data.id&&S.convs[e.data.id])openConv(e.data.id);
  });
}

/* =========================== appels WebRTC =========================== */
var ICE={iceServers:[{urls:'stun:stun.l.google.com:19302'},{urls:'stun:stun1.l.google.com:19302'},{urls:'stun:stun2.l.google.com:19302'}]};
var C=null,ringTimer=null;
function beep(on){
  clearInterval(ringTimer);if(!on)return;
  var ac;try{ac=new (window.AudioContext||window.webkitAudioContext)();}catch(e){return;}
  function b(){try{var o=ac.createOscillator(),g=ac.createGain();o.frequency.value=440;g.gain.value=.08;o.connect(g);g.connect(ac.destination);o.start();setTimeout(function(){o.stop();},400);}catch(e){}}
  b();ringTimer=setInterval(b,1800);
}
function nameOf(id){return (S.convs[id]||{}).name||id;}
function callUI(state,btns){
  show($('call'),true);$('cName').textContent=nameOf(C.peer);$('cSt').textContent=state;
  var a=$('cAv');a.textContent=initials(nameOf(C.peer));
  var box=$('cBtns');box.textContent='';btns.forEach(function(b){box.appendChild(b);});
}
function svgBtn(cls,path,fn){
  var b=h('button',{class:'cb '+cls,onclick:fn});b.innerHTML='<svg viewBox="0 0 24 24"><path d="'+path+'"/></svg>';return b;
}
var P_END='M12 9c-1.6 0-3.1.25-4.5.7v3.1c0 .4-.2.7-.6.9a9 9 0 0 0-2.3 1.7.9.9 0 0 1-1.3 0L.3 13.7a1 1 0 0 1-.3-.7c0-.3.1-.5.3-.7C3.1 9.6 7.3 8 12 8s8.9 1.6 11.7 4.3c.2.2.3.4.3.7 0 .3-.1.5-.3.7l-2.5 2.4a.9.9 0 0 1-1.3 0 9 9 0 0 0-2.3-1.7c-.4-.2-.6-.5-.6-.9V9.7C15.100 9.250 13.600 9 12 9z';
var P_OK='M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11.4 11.4 0 0 0 .57 3.6 1 1 0 0 1-.25 1z';
var P_MIC='M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1A7 7 0 0 0 19 11z';
var P_CAM='M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11z';

function newPC(){
  var pc=new RTCPeerConnection(ICE);C.pc=pc;
  pc.onicecandidate=function(e){
    if(e.candidate)send({type:'WEBRTC_ICE_CANDIDATE',call_id:C.id,sender_id:S.uid,receiver_id:C.peer,
      candidate:e.candidate.candidate,sdp_mid:e.candidate.sdpMid||'',sdp_mline_index:e.candidate.sdpMLineIndex||0});
  };
  pc.ontrack=function(e){$('rv').srcObject=e.streams[0];};
  pc.oniceconnectionstatechange=function(){
    var s=pc.iceConnectionState;
    if(s==='connected'||s==='completed'){beep(false);C.t0=C.t0||Date.now();$('cSt').textContent='En communication';}
    if(s==='failed'){endCall(true,'Connexion perdue');}
  };
  return pc;
}
function getMedia(video){
  return navigator.mediaDevices.getUserMedia({audio:true,video:video?{facingMode:'user'}:false}).then(function(s){
    C.local=s;$('lv').srcObject=s;show($('lv'),video);
    s.getTracks().forEach(function(t){C.pc.addTrack(t,s);});
  });
}
function callControls(){
  var mute=svgBtn('',P_MIC,function(){
    var on=C.local&&C.local.getAudioTracks()[0];if(!on)return;on.enabled=!on.enabled;mute.classList.toggle('off',!on.enabled);
  });
  var arr=[mute];
  if(C.video)arr.push(svgBtn('',P_CAM,function(){var v=C.local&&C.local.getVideoTracks()[0];if(v){v.enabled=!v.enabled;}}));
  arr.push(svgBtn('red',P_END,function(){endCall(true);}));
  return arr;
}
function startCall(peer,name,video){
  if(C){toast('Un appel est déjà en cours');return;}
  if(!S.authed){toast('Hors ligne');return;}
  if(!navigator.mediaDevices||!window.RTCPeerConnection){toast('Appels non pris en charge par ce navigateur');return;}
  if(name&&!S.convs[peer])S.convs[peer]={id:peer,name:name};
  C={id:uuid(),peer:peer,video:video,dir:'out',ice:[],remoteSet:false};
  closeModal();callUI('Appel en cours…',[svgBtn('red',P_END,function(){endCall(true);})]);beep(true);
  newPC();
  getMedia(video).then(function(){
    send({type:'CALL_OFFER',call_id:C.id,caller_id:S.uid,receiver_id:peer,call_type:video?'VIDEO':'VOICE',
      caller_name:S.me.name||S.uid,caller_avatar:'',is_group:false,timestamp:Date.now()});
    return C.pc.createOffer();
  }).then(function(o){
    return C.pc.setLocalDescription(o).then(function(){
      send({type:'WEBRTC_OFFER',call_id:C.id,sender_id:S.uid,receiver_id:peer,is_group:false,sdp:o.sdp});
    });
  }).catch(function(e){toast('Appel impossible : '+(e&&e.message?e.message:e));endCall(false);});
  C.timeout=setTimeout(function(){if(C&&!C.t0){endCall(true,'Pas de réponse');}},45000);
}
function callIncoming(d){
  if(d.is_group){return;}
  if(C){send({type:'CALL_BUSY',call_id:d.call_id,caller_id:d.caller_id,receiver_id:S.uid,timestamp:Date.now()});return;}
  var peer=d.caller_id;if(!S.convs[peer])S.convs[peer]={id:peer,name:d.caller_name||peer,unread:0};
  C={id:d.call_id,peer:peer,video:d.call_type==='VIDEO',dir:'in',ice:[],remoteSet:false,offer:null,accepted:false};
  callUI((C.video?'Appel vidéo':'Appel vocal')+' entrant…',[
    svgBtn('red',P_END,function(){send({type:'CALL_REJECT',call_id:C.id,caller_id:C.peer,receiver_id:S.uid,timestamp:Date.now()});endCall(false);}),
    svgBtn('grn',P_OK,acceptCall)]);
  beep(true);notify('Appel entrant',nameOf(peer));
  C.timeout=setTimeout(function(){if(C&&!C.accepted)endCall(false,'Appel manqué');},45000);
}
function acceptCall(){
  if(!C||C.accepted)return;C.accepted=true;beep(false);clearTimeout(C.timeout);
  callUI('Connexion…',callControls());
  newPC();
  send({type:'CALL_ACCEPT',call_id:C.id,caller_id:C.peer,receiver_id:S.uid,call_type:C.video?'VIDEO':'VOICE',timestamp:Date.now()});
  getMedia(C.video).then(function(){if(C.offer)answerNow();}).catch(function(e){toast('Micro/caméra refusé');endCall(true);});
}
function answerNow(){
  var offer=C.offer;C.offer=null;
  C.pc.setRemoteDescription({type:'offer',sdp:offer}).then(function(){
    C.remoteSet=true;drainIce();return C.pc.createAnswer();
  }).then(function(a){
    return C.pc.setLocalDescription(a).then(function(){
      send({type:'WEBRTC_ANSWER',call_id:C.id,sender_id:S.uid,receiver_id:C.peer,sdp:a.sdp});
    });
  }).catch(function(e){toast('Erreur appel : '+e.message);endCall(true);});
}
function callRtcOffer(d){
  if(!C||d.call_id!==C.id||C.dir!=='in')return;
  C.offer=d.sdp;if(C.accepted&&C.pc&&C.local)answerNow();
}
function callAccepted(d){
  if(!C||d.call_id!==C.id||C.dir!=='out')return;
  clearTimeout(C.timeout);beep(false);callUI('Connexion…',callControls());
}
function callRtcAnswer(d){
  if(!C||d.call_id!==C.id||C.dir!=='out'||!C.pc)return;
  C.pc.setRemoteDescription({type:'answer',sdp:d.sdp}).then(function(){C.remoteSet=true;drainIce();}).catch(function(){});
}
function callRtcIce(d){
  if(!C||d.call_id!==C.id)return;
  var c={candidate:d.candidate,sdpMid:d.sdp_mid||null,sdpMLineIndex:parseInt(d.sdp_mline_index||0,10)};
  if(C.remoteSet&&C.pc)C.pc.addIceCandidate(c).catch(function(){});else C.ice.push(c);
}
function drainIce(){var q=C.ice;C.ice=[];q.forEach(function(c){C.pc.addIceCandidate(c).catch(function(){});});}
function callRemoteEnd(d){
  if(!C||d.call_id!==C.id)return;
  var msg={CALL_REJECT:'Appel refusé',CALL_BUSY:'Ligne occupée',CALL_CANCEL:'Appel annulé',CALL_END:'Appel terminé',CALL_MISSED:'Pas de réponse'}[d.type];
  endCall(false,msg);
}
function endCall(notifyPeer,msg){
  if(!C)return;var c=C;C=null;
  clearTimeout(c.timeout);beep(false);
  if(notifyPeer){
    if(c.dir==='out'&&!c.t0)send({type:'CALL_CANCEL',call_id:c.id,sender_id:S.uid,receiver_id:c.peer,timestamp:Date.now()});
    else send({type:'CALL_END',call_id:c.id,sender_id:S.uid,receiver_id:c.peer,timestamp:Date.now()});
  }
  try{if(c.local)c.local.getTracks().forEach(function(t){t.stop();});}catch(e){}
  try{if(c.pc)c.pc.close();}catch(e){}
  $('rv').srcObject=null;$('lv').srcObject=null;show($('call'),false);
  if(msg)toast(msg);
  if(S.tab==='calls')loadCalls();
}

/* =========================== cycle de vie =========================== */
function enterApp(){
  show($('login'),false);show($('app'),true);
  $('meAv').textContent=initials(S.me.name||S.uid);
  setConn(true);refreshAll();setTab('chats');
}
function refreshAll(){renderList();if(S.cur)renderMsgs();}
function logout(expired){
  if(!expired&&S.token)send({type:'WEB_LOGOUT',web_token:S.token});
  DB.wipe();
  store('dnk_uid',null);store('dnk_tok',null);store('dnk_me',null);
  S.uid=null;S.token=null;S.authed=false;S.convs={};S.msgs={};S.loaded={};S.cur=null;S.calls=[];S.statuses=[];S.files={};S.lastSync=0;S.phoneOnline=null;
  if(C)endCall(false);
  show($('app'),false);show($('login'),true);
  $('bSend').disabled=false;$('bVerify').disabled=false;$('code').value='';
  $('lsub').textContent='Version web — liez ce navigateur à votre compte DnK Messenger.';
  loginTab(true);
  lerr(expired?'Session expirée : reconnectez-vous.':'');
  setTimeout(function(){try{S.ws&&S.ws.close();}catch(e){}},300);
}

/* =========================== événements UI =========================== */
$('bSend').onclick=doLoginRequest;
$('phone').addEventListener('keydown',function(e){if(e.key==='Enter')doLoginRequest();});
$('bVerify').onclick=doVerify;
$('code').addEventListener('keydown',function(e){if(e.key==='Enter')doVerify();});
$('bBack').onclick=function(){show($('l1'),true);show($('l2'),false);lerr('');$('bSend').disabled=false;};
$('tQr').onclick=function(){loginTab(true);};
$('tPh').onclick=function(){loginTab(false);};
Array.prototype.forEach.call(document.querySelectorAll('.tab'),function(b){b.onclick=function(){setTab(b.getAttribute('data-t'));};});
$('fab').onclick=function(){if(S.tab==='status')newStatusSheet();else newChatSheet();};
$('bSendMsg').onclick=submitText;
$('txt').addEventListener('keydown',function(e){if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();submitText();}});
$('txt').addEventListener('input',function(){
  this.style.height='auto';this.style.height=Math.min(this.scrollHeight,140)+'px';
  if(S.cur&&!(S.convs[S.cur]||{}).is_group&&(!S._tp||Date.now()-S._tp>2500)){S._tp=Date.now();send({type:'TYPING',sender_id:S.uid,receiver_id:S.cur,timestamp:Date.now()});}
});
$('bAttach').onclick=function(){$('file').click();};
$('file').onchange=function(){pickFile(this.files[0]);this.value='';};
$('bMic').onclick=toggleRec;
$('bBackChat').onclick=function(){$('app').classList.remove('chatting');S.cur=null;show($('chat'),false);show($('welcome'),true);renderList();};
$('bVoice').onclick=function(){if(S.cur)startCall(S.cur,nameOf(S.cur),false);};
$('bVideo').onclick=function(){if(S.cur)startCall(S.cur,nameOf(S.cur),true);};
$('modal').onclick=function(e){if(e.target===this)closeModal();};
$('viewer').onclick=function(){show(this,false);};
$('bTheme').onclick=function(){
  var cur=document.documentElement.getAttribute('data-theme');
  var next=cur==='dark'?'light':'dark';document.documentElement.setAttribute('data-theme',next);store('dnk_theme',next);
};
document.addEventListener('visibilitychange',function(){if(!document.hidden&&S.cur){markRead(S.cur,S.msgs[S.cur]||[]);}});

/* =========================== démarrage =========================== */
(function init(){
  var th=store('dnk_theme');if(th)document.documentElement.setAttribute('data-theme',th);
  var u=store('dnk_uid'),t=store('dnk_tok');
  if(u&&t){
    S.uid=u;S.token=t;try{S.me=JSON.parse(store('dnk_me')||'{}');}catch(e){}
    show($('login'),false);isReady=false;loadLocal().then(connect);
  }else connect();
  registerSW();
})();
})();
</script>
</body>
</html>
"""

# =============================================================================
#  SERVEUR : routage des événements + HTTP/WebSocket
# =============================================================================
class Server(Hub):

    def __init__(self, store: Store, gas: Optional[GasClient]):
        super().__init__(store, gas)
        self.all_conns: Set[Conn] = set()
        self.gateways: Set[Conn] = set()
        self.sms_queue: Dict[str, dict] = {}
        self.sms_times: List[float] = []
        self.sms_rr = 0

    # ---- utilitaires --------------------------------------------------------
    def members_of(self, data: dict) -> List[str]:
        return [m.strip() for m in (data.get("member_ids") or "").split(",") if m.strip()]

    async def has_push(self, uid: str) -> bool:
        if not self.gas or uid not in self.fcm_tokens:
            return False
        return bool(await run_blocking(self.gas.fcm))

    # ---- authentification ----------------------------------------------------------
    async def on_auth(self, conn: Conn, data: dict):
        uid = (data.get("user_id") or "").strip()
        if not uid:
            await conn.send({"type": "AUTH_FAILED", "reason": "user_id manquant"})
            return
        if data.get("client") == "web":
            if not self.check_web_session(data.get("web_token") or "", uid):
                await conn.send({"type": "AUTH_FAILED", "reason": "WEB_SESSION"})
                return
            conn.kind = "web"
        if conn.kind != "web" and CONF.get("enforce_verified"):
            proof = self.otp_proofs.get(str(data.get("otp_token") or ""))
            proven = bool(proof and proof[0] == uid and proof[1] > time.time())
            if not proven and not self.users.get(uid, {}).get("phone_verified"):
                await conn.send({"type": "AUTH_FAILED", "reason": "OTP_REQUIRED"})
                return
            if proven and not self.users.get(uid, {}).get("phone_verified"):
                self.users.setdefault(uid, {})["phone_verified"] = True
                await self.store.setkey("index/users.json", uid, self.users[uid])
        first = conn.kind != "web" and not self.has_apk(uid)
        self.register(conn, uid)
        if conn.kind != "web":
            await self.touch_user(uid, data)
        tok = data.get("fcm_token")
        if tok and self.fcm_tokens.get(uid) != tok:
            self.fcm_tokens[uid] = tok
            await self.store.setkey("index/fcm_tokens.json", uid, tok)
        await conn.send({"type": "AUTH_SUCCESS", "user_id": uid, "timestamp": now_ms()})
        if first:
            await self.presence(uid, True)
        for other in self.online_ids()[:200]:
            if other != uid:
                u = self.users.get(other, {})
                await conn.send({"type": "USER_ONLINE", "user_id": other, "handle": u.get("handle", ""),
                                 "is_online": True, "last_seen": now_ms(), "timestamp": now_ms()})
        if conn.kind != "web":
            await self.deliver(uid, {"type": "DEVICE_STATUS", "phone_online": True}, kinds="web")
            await self.flush_pending(conn, uid)
            await self.flush_call_queue(conn, uid)
        else:
            await conn.send({"type": "DEVICE_STATUS", "phone_online": self.has_apk(uid)})

    # ======================================================================================
    #  PASSERELLE SMS : une APK « SMS Gateway » (carte SIM) se connecte en WebSocket et envoie
    #  les SMS demandés par le serveur (OTP). Protocole : voir SMS_GATEWAY_PROTOCOL.md
    # ======================================================================================
    @staticmethod
    def mask_phone(p: str) -> str:
        return (p[:6] + "***" + p[-3:]) if len(p) > 9 else "***"

    def gateway_alive(self) -> List[Conn]:
        return [g for g in self.gateways if g.alive]

    async def on_gateway_auth(self, conn: Conn, data: dict):
        tok = CONF.get("sms_token") or ""
        given = str(data.get("token") or "")
        if not tok or not secrets.compare_digest(given.encode(), tok.encode()):
            log.warning("Passerelle SMS refusée (jeton invalide) depuis %s", conn.ip)
            await conn.send({"type": "SMS_GATEWAY_ERROR", "error": "TOKEN_INVALID"})
            await conn.close(4001)
            return
        conn.role = "sms_gateway"
        conn.device_id = str(data.get("device_id") or conn.id)[:64]
        self.gateways.add(conn)
        log.info("Passerelle SMS connectée : %s (%d active(s))", conn.device_id, len(self.gateway_alive()))
        await conn.send({"type": "SMS_GATEWAY_READY", "server_time": now_ms(),
                         "pending": sum(1 for e in self.sms_queue.values() if e["status"] == "QUEUED"),
                         "ping_interval_s": 25})
        await self.flush_sms_queue()

    async def send_sms(self, to: str, message: str, purpose: str, on_fail=None) -> Tuple[bool, str]:
        """Met un SMS en file et le transmet à une passerelle. Retourne (ok, erreur)."""
        if not CONF.get("sms_token"):
            return False, "SMS non configuré sur le serveur"
        to = format_congo(to)
        if not re.match(r"^\+[0-9]{8,15}$", to):
            return False, "Numéro invalide"
        if not self.gateway_alive():
            return False, "Passerelle SMS hors ligne"
        hour = [t for t in self.sms_times if time.time() - t < 3600]
        self.sms_times = hour
        if len(hour) >= int(CONF.get("sms_max_per_hour", 100)):
            log.error("Plafond horaire de SMS atteint (%d)", len(hour))
            return False, "Limite d'envoi de SMS atteinte, réessayez plus tard"
        self.sms_times.append(time.time())
        entry = {"sms_id": uuid.uuid4().hex, "to": to, "message": message, "purpose": purpose,
                 "created_at": now_ms(), "expires_at": now_ms() + 120_000, "status": "QUEUED",
                 "gateway": None, "on_fail": on_fail}
        self.sms_queue[entry["sms_id"]] = entry
        await self.dispatch_sms(entry)
        return True, ""

    async def dispatch_sms(self, entry: dict) -> bool:
        gws = self.gateway_alive()
        if not gws:
            return False
        gw = gws[self.sms_rr % len(gws)]
        self.sms_rr += 1
        ok = await gw.send({"type": "SEND_SMS", "sms_id": entry["sms_id"], "to": entry["to"],
                            "message": entry["message"], "purpose": entry["purpose"],
                            "created_at": entry["created_at"], "expires_at": entry["expires_at"]})
        if ok:
            entry["status"] = "DISPATCHED"
            entry["gateway"] = gw.id
            log.info("SMS %s (%s) transmis à la passerelle %s", entry["sms_id"][:8], entry["purpose"], gw.device_id)
        return ok

    async def flush_sms_queue(self):
        for e in list(self.sms_queue.values()):
            if e["status"] == "QUEUED" and e["expires_at"] > now_ms():
                await self.dispatch_sms(e)

    async def sms_failed(self, entry: dict, reason: str):
        entry["status"] = "FAILED"
        cb = entry.get("on_fail")
        entry["on_fail"] = None
        if cb:
            try:
                await cb(reason)
            except Exception:
                pass

    async def on_sms_status(self, conn: Conn, data: dict):
        e = self.sms_queue.get(str(data.get("sms_id") or ""))
        if not e:
            return
        st = str(data.get("status") or "").upper()
        if st in ("ACCEPTED", "SENT", "DELIVERED"):
            if e["status"] != "DELIVERED":
                e["status"] = st
            e["on_fail"] = None if st in ("SENT", "DELIVERED") else e["on_fail"]
            log.info("SMS %s : %s", e["sms_id"][:8], st)
        elif st == "FAILED":
            log.warning("SMS %s : ÉCHEC (%s) vers %s", e["sms_id"][:8], data.get("error"), self.mask_phone(e["to"]))
            await self.sms_failed(e, "Échec de l'envoi du SMS")
        e["status_at"] = now_ms()

    async def sms_housekeeping(self):
        now = now_ms()
        for sid, e in list(self.sms_queue.items()):
            if e["status"] in ("QUEUED", "DISPATCHED") and e["expires_at"] < now:
                await self.sms_failed(e, "Le SMS n'a pas pu être envoyé à temps")
            if e["created_at"] < now - 600_000:
                self.sms_queue.pop(sid, None)

    # ======================================================================================
    #  OTP (connexion web, inscription/restauration APK) — canaux : app, sms
    # ======================================================================================
    def otp_text(self, code: str) -> str:
        tpl = CONF.get("sms_template") or "DnK Messenger : votre code de verification est {code}. Valable {minutes} min. Ne le partagez avec personne."
        return tpl.replace("{code}", code).replace("{minutes}", "5")

    async def issue_otp(self, conn: Conn, phone: str, purpose: str, need_account: bool,
                        on_fail) -> Tuple[bool, str]:
        """Génère un code, l'envoie selon la politique (otp_channel). Retourne (ok, canal|erreur)."""
        phone_f = format_congo(phone)
        uid = uid_from_phone(phone)
        if len(phone_digits(phone_f)) < 8:
            return False, "Numéro invalide"
        known = self.known_account(uid)
        if need_account and not known:
            return False, "Numéro inconnu. Ouvrez d'abord l'application DnK Messenger sur votre téléphone."
        day = [t for t in self.otp_requests.get(uid, []) if time.time() - t < 86400]
        if len(day) >= CONF["otp_per_day"]:
            self.otp_requests[uid] = day
            return False, "Limite de %d codes par jour atteinte pour ce numéro. Réessayez demain." % CONF["otp_per_day"]
        day.append(time.time())
        self.otp_requests[uid] = day

        code = "%06d" % secrets.randbelow(1000000)
        policy = str(CONF.get("otp_channel") or "auto").lower()
        app_online = bool(known and known in self.conns and any(c.kind != "web" for c in self.conns[known]))
        channels: List[str]
        if purpose != "WEB_LOGIN" or not known:
            channels = ["sms"]                      # pas d'APK à joindre : SMS uniquement
        elif policy == "app":
            channels = ["app"]
        elif policy == "sms":
            channels = ["sms"]
        elif policy == "both":
            channels = ["app", "sms"]
        else:                                       # auto : app si en ligne (gratuit), sinon SMS, sinon push
            channels = ["app"] if app_online else (["sms", "app"] if self.gateway_alive() else ["app"])

        used: List[str] = []
        last_err = "Aucun canal disponible"
        for ch in channels:
            if ch == "app" and known:
                ev = {"type": "ADMIN_SYSTEM_MESSAGE", "message_id": "sys_" + uuid.uuid4().hex,
                      "conversation_id": SYSTEM_ID, "sender_id": SYSTEM_ID, "sender_name": "DnK Messenger",
                      "receiver_id": known, "message_type": "TEXT",
                      "content": "Code de connexion web : %s (valable 5 minutes). Ne le communiquez à personne." % code,
                      "created_at": now_ms(), "timestamp": now_ms()}
                if await self.deliver(known, ev):
                    used.append("app")
                elif await self.has_push(known):
                    asyncio.create_task(self.push_fcm(known, ev))
                    used.append("app")
                else:
                    last_err = "Votre téléphone est hors ligne : ouvrez l'application puis réessayez."
            elif ch == "sms":
                async def sms_fail(reason: str):
                    if "app" not in used:  # le code est parti par l'app : pas d'erreur à afficher
                        await on_fail(reason)
                ok, err = await self.send_sms(phone_f, self.otp_text(code), "OTP_" + purpose, on_fail=sms_fail)
                if ok:
                    used.append("sms")
                else:
                    last_err = err
        if not used:
            return False, last_err
        self.otps["%s:%s" % (purpose, uid)] = {"hash": hashlib.sha256(code.encode()).hexdigest(),
                                               "exp": time.time() + 300, "tries": 0}
        log.info("Code %s envoyé à %s par %s", purpose, self.mask_phone(phone_f), "+".join(used))
        return True, "+".join(used)

    def check_otp(self, purpose: str, phone: str, code: str) -> Tuple[bool, str]:
        uid = uid_from_phone(phone)
        k = "%s:%s" % (purpose, uid)
        o = self.otps.get(k)
        if not o or o["exp"] < time.time():
            return False, "Code expiré. Demandez-en un nouveau."
        o["tries"] += 1
        if o["tries"] > 10:
            self.otps.pop(k, None)
            return False, "Trop d'essais. Demandez un nouveau code."
        given = hashlib.sha256(str(code or "").strip().encode()).hexdigest()
        if not secrets.compare_digest(given, o["hash"]):
            return False, "Code incorrect."
        self.otps.pop(k, None)
        return True, ""

    # ---- connexion web par code ------------------------------------------------------------
    async def web_login_request(self, conn: Conn, data: dict):
        async def failed(reason: str):
            await conn.send({"type": "WEB_LOGIN_ERROR", "error": reason})
        ok, res = await self.issue_otp(conn, data.get("phone", ""), "WEB_LOGIN", True, failed)
        if not ok:
            await failed(res)
            return
        await conn.send({"type": "WEB_LOGIN_CODE_SENT", "channel": res})

    async def web_login_verify(self, conn: Conn, data: dict):
        ok, err = self.check_otp("WEB_LOGIN", data.get("phone", ""), data.get("code", ""))
        uid = self.known_account(uid_from_phone(data.get("phone", "")))
        if not ok or not uid:
            await conn.send({"type": "WEB_LOGIN_ERROR", "error": err or "Compte introuvable."})
            return
        token = await self.create_web_session(uid)
        u = self.users.get(uid, {})
        await conn.send({"type": "WEB_LOGIN_OK", "user_id": uid, "token": token,
                         "profile": {"name": u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip(),
                                     "phone": u.get("phone", ""), "handle": u.get("handle", "")}})

    # ---- OTP générique pour l'APK (inscription / restauration / reconnexion) -----------------
    async def on_otp_request(self, conn: Conn, data: dict):
        rid = data.get("request_id")
        purpose = str(data.get("purpose") or "REGISTER").upper()
        if purpose not in ("REGISTER", "RESTORE", "LOGIN"):
            purpose = "REGISTER"

        async def failed(reason: str):
            await conn.send({"type": "OTP_ERROR", "request_id": rid, "error": reason, "code": "SMS_FAILED"})
        ok, res = await self.issue_otp(conn, data.get("phone", ""), "APK_" + purpose, False, failed)
        if not ok:
            await conn.send({"type": "OTP_ERROR", "request_id": rid, "error": res, "code": "SEND_FAILED"})
            return
        await conn.send({"type": "OTP_SENT", "request_id": rid, "phone": format_congo(data.get("phone", "")),
                         "channel": res, "expires_in": 300})

    async def on_otp_verify(self, conn: Conn, data: dict):
        rid = data.get("request_id")
        purpose = str(data.get("purpose") or "REGISTER").upper()
        if purpose not in ("REGISTER", "RESTORE", "LOGIN"):
            purpose = "REGISTER"
        ok, err = self.check_otp("APK_" + purpose, data.get("phone", ""), data.get("code", ""))
        if not ok:
            await conn.send({"type": "OTP_ERROR", "request_id": rid, "error": err, "code": "VERIFY_FAILED"})
            return
        uid = uid_from_phone(data.get("phone", ""))
        proof = secrets.token_urlsafe(24)
        self.otp_proofs[proof] = (uid, time.time() + 600)
        for t in [t for t, (_, e) in self.otp_proofs.items() if e < time.time()]:
            self.otp_proofs.pop(t, None)
        await conn.send({"type": "OTP_VERIFIED", "request_id": rid, "phone": format_congo(data.get("phone", "")),
                         "user_id": uid, "otp_token": proof, "account_exists": bool(self.known_account(uid)),
                         "valid_for_s": 600})

    # ---- messages -------------------------------------------------------------------
    async def on_send_message(self, conn: Conn, data: dict, group: bool):
        me = conn.uid
        mid = data.get("message_id") or uuid.uuid4().hex
        data["message_id"] = mid
        data["sender_id"] = me
        ev = dict(data)
        ev["type"] = "RECEIVE_MESSAGE"
        ev["created_at"] = data.get("timestamp") or now_ms()
        if group:
            members = self.members_of(data)
            gid = data.get("receiver_id") or data.get("conversation_id") or ""
            ev["is_group"] = True
            ev["conversation_id"] = data.get("conversation_id") or gid
            targets = [self.resolve(m) for m in members if self.resolve(m) != me]
        else:
            rid = self.resolve(data.get("receiver_id") or "")
            if not rid:
                return
            ev["receiver_id"] = rid
            targets = [rid]
        # Temps réel d'abord. Drive ne sert que de transit : on ne stocke que pour un APK hors ligne.
        stored: Optional[dict] = None
        queued = False
        for t in targets:
            ev_t = dict(ev)
            await self.deliver(t, ev_t, kinds="web")
            if not await self.deliver(t, ev_t, kinds="apk"):
                queued = True
                if stored is None:
                    stored = await self.stash_message(ev)
                await self.queue_pending(t, stored)
                asyncio.create_task(self.push_fcm(t, ev_t))
        # Synchronisation : mes autres appareils voient le message envoyé
        echo = dict(ev)
        echo["type"] = "SYNC_OUTGOING"
        echo["origin"] = conn.kind
        await self.deliver(me, echo, exclude=conn)
        if conn.kind == "web" and not self.has_apk(me):
            if stored is None:
                stored = await self.stash_message(ev)
            await self.queue_pending(me, stored, sync_out=True)
        await conn.send({"type": "MESSAGE_SENT", "message_id": mid, "status": "SENT", "queued": queued})

    async def on_delete_message(self, conn: Conn, data: dict):
        me = conn.uid
        mid = data.get("message_id")
        ev = {"type": "MESSAGE_DELETED", "message_id": mid, "conversation_id": data.get("conversation_id")}
        targets = [self.resolve(data["receiver_id"])] if data.get("receiver_id") else self.members_of(data)
        targets = [t for t in targets if t and t != me]
        for t in targets:
            await self.deliver(t, ev)
            await self.drop_pending(t, {mid})     # pas encore livré : il disparaît de la file
        await self.deliver(me, dict(ev, origin=conn.kind), exclude=conn)

    async def on_status(self, conn: Conn, data: dict, t: str):
        me = conn.uid
        if t == "POST_STATUS":
            sid = data.get("status_id") or uuid.uuid4().hex
            created = data.get("created_at") or now_ms()
            ev = {
                "type": "NEW_STATUS", "status_id": sid, "author_id": me,
                "author_name": data.get("author_name", ""), "author_avatar": data.get("author_avatar"),
                "status_type": data.get("status_type", "TEXT"), "content": data.get("content", ""),
                "file_base64": data.get("file_base64"), "thumbnail_base64": data.get("thumbnail_base64"),
                "file_name": data.get("file_name"), "mime_type": data.get("mime_type"),
                "file_size": data.get("file_size"), "duration_ms": data.get("duration_ms"),
                "background_color_hex": data.get("background_color_hex", "#0F766E"),
                "allow_download": data.get("allow_download", False),
                "created_at": created, "expires_at": data.get("expires_at", created + 86400000)}
            stored = {k: v for k, v in ev.items() if k not in HEAVY_KEYS}
            if ev.get("file_base64"):
                ref = "users/%s/statuts/%d_%s_%s" % (safe_name(me), int(now_ms()), safe_name(sid)[:40],
                                                    safe_name(ev.get("file_name") or "media"))
                try:
                    self.store.put_blob(ref, base64.b64decode(ev["file_base64"]))
                    stored["file_ref"] = ref
                except Exception:
                    pass
            await self.store.append("users/%s/statuts/statuts.json" % safe_name(me), stored, key="status_id", max_len=200)
            await self.broadcast(ev, exclude=me)
            await self.deliver(me, dict(ev, origin=conn.kind), exclude=conn)
        else:  # DELETE_STATUS / STATUS_DELETED
            sid = data.get("status_id")
            path = "users/%s/statuts/statuts.json" % safe_name(me)
            cur = await self.store.read(path, list)
            await self.store.set(path, [s for s in cur if s.get("status_id") != sid])
            ev = {"type": "DELETE_STATUS", "status_id": sid, "author_id": me}
            await self.broadcast(ev, exclude=me)
            await self.deliver(me, ev, exclude=conn)

    async def on_call(self, conn: Conn, data: dict, t: str):
        me = conn.uid
        cid = data.get("call_id")
        now = now_ms()
        if t == "CALL_OFFER":
            data["caller_id"] = me
            group = bool(data.get("is_group"))
            targets = [self.resolve(m) for m in self.members_of(data) if self.resolve(m) != me] if group \
                else [self.resolve(data.get("receiver_id") or "")]
            targets = [x for x in targets if x and x != me]
            await self.log_call(cid, data, "ringing", origin=conn.kind)
            self.call_handlers[(cid, me)] = conn.id
            if len(self.call_handlers) > 4000:
                for k in list(self.call_handlers)[:1000]:
                    self.call_handlers.pop(k, None)
            any_wait = False
            for tgt in targets:
                d = dict(data)
                d["receiver_id"] = tgt if not group else data.get("receiver_id")
                got_web = await self.deliver(tgt, d, kinds="web")
                if await self.deliver(tgt, d, kinds="apk"):
                    any_wait = True
                    continue
                self.queue_call_packet(tgt, d)
                if await self.has_push(tgt):
                    any_wait = True
                    asyncio.create_task(self.push_fcm(tgt, d))
                elif got_web:
                    any_wait = True
                else:
                    self.call_queue.pop(tgt, None)
            if not any_wait:
                await self.log_call(cid, data, "missed")
                await conn.send({"type": "CALL_MISSED", "call_id": cid, "caller_id": me,
                                 "receiver_id": data.get("receiver_id"),
                                 "call_type": data.get("call_type", "VOICE"), "timestamp": now})
            return
        # autres signaux : même routage que le relais historique
        if data.get("is_group") and data.get("member_ids"):
            targets = [m for m in self.members_of(data) if m != me]
        else:
            target = data.get("receiver_id")
            if t in ("CALL_ACCEPT", "CALL_REJECT", "CALL_BUSY"):
                target = data.get("caller_id") or data.get("receiver_id")
            elif t in ("CALL_END", "CALL_CANCEL"):
                target = data.get("receiver_id")
                if target == me:
                    target = data.get("sender_id") or data.get("caller_id")
            targets = [target] if target and target != me else []
        status = {"CALL_ACCEPT": "accepted", "CALL_REJECT": "rejected", "CALL_BUSY": "busy",
                  "CALL_CANCEL": "cancelled", "CALL_END": "ended", "CALL_MISSED": "missed"}.get(t)
        if status:
            await self.log_call(cid, data, status)
        if t == "CALL_ACCEPT":
            self.call_handlers[(cid, me)] = conn.id
        if t in ("CALL_ACCEPT", "CALL_REJECT"):   # les autres appareils du destinataire cessent de sonner
            await self.deliver(me, {"type": "CALL_ANSWERED_ELSEWHERE", "call_id": cid, "action": t,
                                    "by": conn.kind, "timestamp": now}, exclude=conn)
        for tgt in targets:
            tgt = self.resolve(tgt)
            if t in ("CALL_END", "CALL_CANCEL", "CALL_REJECT"):
                self.call_queue.pop(tgt, None)
            if t in ("CALL_ACCEPT", "CALL_REJECT", "CALL_BUSY"):
                await self.deliver_call(tgt, data, cid)
            else:
                await self.deliver(tgt, data)
        if t in ("CALL_END", "CALL_CANCEL", "CALL_REJECT", "CALL_MISSED") and cid:
            for k in [k for k in self.call_handlers if k[0] == cid]:
                self.call_handlers.pop(k, None)

    # ---- requêtes spécifiques au client web ---------------------------------------------------
    async def on_web_query(self, conn: Conn, data: dict, t: str):
        me = conn.uid
        rid = data.get("request_id")
        if t == "FILE_REQUEST":
            ref = str(data.get("file_ref") or "")
            if not re.match(r"^users/[^/]+/(fichiers|statuts)/[^/]+$", ref) or ".." in ref:
                return
            b = await self.store.get_blob(ref)
            await conn.send({"type": "FILE_RESPONSE", "request_id": rid, "file_ref": ref,
                             "data_base64": base64.b64encode(b).decode() if b else ""})
        elif t == "STATUSES_REQUEST":
            authors = [me] + [self.resolve(a) for a in (data.get("author_ids") or [])[:100]]
            out = []
            for pid in dict.fromkeys(authors):
                if pid not in self.users:
                    continue
                for s in await self.store.read("users/%s/statuts/statuts.json" % safe_name(pid), list):
                    if (s.get("expires_at") or 0) > now_ms():
                        out.append(s)
            await conn.send({"type": "STATUSES_RESPONSE", "request_id": rid, "statuses": out})
        elif t == "LOOKUP_PHONE":
            uid = self.known_account(uid_from_phone(data.get("phone", "")))
            if not uid:
                await conn.send({"type": "LOOKUP_RESPONSE", "request_id": rid, "found": False})
            else:
                u = self.users[uid]
                await conn.send({"type": "LOOKUP_RESPONSE", "request_id": rid, "found": True, "user_id": uid,
                                 "name": u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip(),
                                 "phone": u.get("phone", ""), "handle": u.get("handle", ""),
                                 "online": self.has_apk(uid)})
        elif t == "CONTACTS_REQUEST":
            out = {}
            for pid in [self.resolve(x) for x in (data.get("ids") or [])[:300]]:
                u = self.users.get(pid)
                if u:
                    out[pid] = {"name": u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip(),
                                "phone": u.get("phone", ""), "handle": u.get("handle", ""), "online": self.has_apk(pid)}
            await conn.send({"type": "CONTACTS_RESPONSE", "request_id": rid, "contacts": out})

    # ---- synchronisation web <-> APK -------------------------------------------------------------
    async def on_sync(self, conn: Conn, data: dict, t: str):
        me = conn.uid
        if conn.kind == "web" and t in ("SYNC_REQUEST", "SYNC_MEDIA_REQUEST"):
            apks = [c for c in self.conns.get(me, ()) if c.kind != "web" and c.alive]
            if not apks:
                await conn.send({"type": "SYNC_UNAVAILABLE", "request_id": data.get("request_id"),
                                 "message_id": data.get("message_id"),
                                 "reason": "Téléphone hors ligne"})
                return
            d = dict(data)
            d["web_conn"] = conn.id
            await apks[0].send(d)
        elif conn.kind != "web" and t in ("SYNC_SNAPSHOT", "SYNC_MEDIA", "SYNC_MEDIA_ERROR"):
            wid = data.get("web_conn")
            for c in list(self.conns.get(me, ())):
                if c.kind == "web" and c.id == wid:
                    await c.send(data)

    async def echo_read(self, conn: Conn, data: dict):
        me = conn.uid
        cid = data.get("conversation_id") or ""
        peer = data.get("sender_id") or ""
        if not (cid or peer):
            return
        await self.deliver(me, {"type": "CONVERSATION_READ_SYNC", "conversation_id": cid, "peer_id": peer,
                                "message_id": data.get("message_id"), "origin": conn.kind,
                                "timestamp": now_ms()}, exclude=conn)

    # ---- liaison du navigateur par QR code -------------------------------------------------------------
    async def on_qr_start(self, conn: Conn, data: dict):
        now = time.time()
        for k in [k for k, v in self.qr.items() if v["exp"] < now or not v["conn"].alive or v["conn"] is conn]:
            self.qr.pop(k, None)
        if len(self.qr) > 500:
            await conn.send({"type": "QR_LOGIN_ERROR", "error": "Serveur occupé, réessayez."})
            return
        qid, nonce = secrets.token_urlsafe(9), secrets.token_urlsafe(18)
        self.qr[qid] = {"nonce": nonce, "conn": conn, "exp": now + 120}
        await conn.send({"type": "QR_LOGIN_CODE", "qr_id": qid, "payload": "DNKLINK|%s|%s" % (qid, nonce),
                         "expires_in": 120})

    async def on_qr_confirm(self, conn: Conn, data: dict):
        """Reçu de l'APK déjà authentifiée qui a scanné le QR : le navigateur reçoit une session."""
        me = conn.uid
        qid = str(data.get("qr_id") or "")
        rec = self.qr.get(qid)
        ok = bool(rec and rec["exp"] > time.time() and rec["conn"].alive and conn.kind != "web"
                  and secrets.compare_digest(rec["nonce"], str(data.get("nonce") or "")))
        if not ok:
            await conn.send({"type": "QR_LINK_RESULT", "ok": False, "error": "Code QR expiré ou invalide."})
            return
        self.qr.pop(qid, None)
        token = await self.create_web_session(me)
        u = self.users.get(me, {})
        await rec["conn"].send({"type": "WEB_LOGIN_OK", "user_id": me, "token": token,
                                "profile": {"name": u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip(),
                                            "phone": u.get("phone", ""), "handle": u.get("handle", "")}})
        await conn.send({"type": "QR_LINK_RESULT", "ok": True, "device": "web"})
        log.info("Navigateur lié par QR : %s", me)

    # ---- aiguillage principal ------------------------------------------------------------------
    async def dispatch(self, conn: Conn, data: dict):
        t = data.get("type", "")
        me = conn.uid
        now = now_ms()

        if t in ("PING", "HEARTBEAT", "KEEPALIVE"):
            await conn.send({"type": "PONG", "timestamp": now})
        elif t == "AUTH":
            await self.on_auth(conn, data)
        elif t == "RESTORE_ACCOUNT_REQUEST":
            req = (data.get("user_id") or me or "").strip()
            log.info("Restauration demandée pour %s", req)
            await conn.send(await self.restore_response(req))
        elif t == "SMS_GATEWAY_AUTH":
            await self.on_gateway_auth(conn, data)
        elif t in ("SMS_STATUS", "SMS_ACK"):
            if conn.role == "sms_gateway":
                await self.on_sms_status(conn, data)
        elif t == "OTP_REQUEST":
            await self.on_otp_request(conn, data)
        elif t == "OTP_VERIFY":
            await self.on_otp_verify(conn, data)
        elif conn.role == "sms_gateway":
            pass  # une passerelle n'est pas un utilisateur
        elif t == "QR_LOGIN_START":
            await self.on_qr_start(conn, data)
        elif t == "WEB_LOGIN_REQUEST":
            await self.web_login_request(conn, data)
        elif t == "WEB_LOGIN_VERIFY":
            await self.web_login_verify(conn, data)
        elif not me:
            await conn.send({"type": "AUTH_REQUIRED"})
        elif t == "QR_LINK_CONFIRM":
            await self.on_qr_confirm(conn, data)
        elif t == "WEB_LOGOUT":
            if conn.kind == "web":
                await self.drop_web_session(str(data.get("web_token") or ""))
        elif t in ("SYNC_REQUEST", "SYNC_MEDIA_REQUEST", "SYNC_SNAPSHOT", "SYNC_MEDIA", "SYNC_MEDIA_ERROR"):
            await self.on_sync(conn, data, t)
        elif t == "FCM_REGISTER_TOKEN":
            tok = data.get("fcm_token")
            if tok:
                self.fcm_tokens[me] = tok
                await self.store.setkey("index/fcm_tokens.json", me, tok)
        elif t == "DISCOVER_PROFILE_BY_PHONE":
            d = phone_digits(data.get("normalized_phone") or data.get("phone_number") or "")
            owner = self.phone_tail.get(d[-8:]) if len(d) >= 8 else None
            if owner and owner != me:
                await conn.send(await self.profile_event(owner, me))
        elif t == "PROFILE_DISCOVERY_RESPONSE":
            tgt = data.get("target_id") or data.get("receiver_id")
            if tgt:
                await self.send_to_user(tgt, data)
        elif t == "PRESENCE_UPDATE":
            await self.presence(me, bool(data.get("is_online", True)))
        elif t == "SEND_MESSAGE":
            await self.on_send_message(conn, data, group=False)
        elif t == "SEND_GROUP_MESSAGE":
            await self.on_send_message(conn, data, group=True)
        elif t == "MESSAGE_DELIVERED":
            s = data.get("sender_id")
            if conn.kind != "web" and data.get("message_id"):
                await self.drop_pending(me, {data.get("message_id")})   # l'APK l'a reçu : fin du transit
            if s and self.resolve(s) != me:
                await self.send_to_user(s, {"type": "MESSAGE_DELIVERED", "message_id": data.get("message_id"),
                                            "receiver_id": me, "delivered_at": data.get("delivered_at", now)})
        elif t == "READ_RECEIPT":
            await self.echo_read(conn, data)
            s = data.get("sender_id")
            if s and self.resolve(s) != me:
                await self.send_to_user(s, {"type": "MESSAGE_READ", "message_id": data.get("message_id"),
                                            "reader_id": data.get("reader_id", me),
                                            "conversation_id": data.get("conversation_id"), "timestamp": now})
        elif t in ("DELETE_MESSAGE", "DELETE_MESSAGE_FOR_EVERYONE"):
            await self.on_delete_message(conn, data)
        elif t in ("TYPING", "USER_TYPING", "TYPING_START", "TYPING_STOP", "STATUS_VIEWED"):
            tgt = data.get("receiver_id") or data.get("author_id")
            if tgt:
                await self.deliver(tgt, data)
        elif t in ("SILENT_SYNC", "SYNC_PULSE", "SYNC_PING"):
            tgt = data.get("target_id") or data.get("receiver_id")
            if tgt:
                await self.deliver(tgt, data)
        elif t in ("SHARE_CONTACT", "SHARE_CONTACT_ACK", "UPDATE_PROFILE", "PROFILE_CHANGE",
                   "PROFILE_UPDATED", "USER_UPDATED"):
            who = data.get("user_id") or data.get("sender_id")
            if who and self.resolve(who) == me:
                await self.touch_user(me, data)
                u = self.users.get(me, {})
                await self.deliver(me, {"type": "PROFILE_SYNC", "user_id": me, "name": u.get("name", ""),
                                        "first_name": u.get("prenom", ""), "last_name": u.get("nom", ""),
                                        "handle": u.get("handle", ""), "phone": u.get("phone", ""),
                                        "avatar_base64": data.get("avatar_base64") or ""}, exclude=conn)
            tgt = data.get("target_id") or data.get("receiver_id")
            if tgt:
                await self.send_to_user(tgt, data)
            else:
                await self.broadcast(data, exclude=me)
        elif t in ("POST_STATUS", "DELETE_STATUS", "STATUS_DELETED"):
            await self.on_status(conn, data, t)
        elif t in ("LIVE_STREAM_START", "LIVE_STREAM_FRAME", "LIVE_STREAM_END"):
            await self.broadcast(data, exclude=me)
        elif t == "LIVE_STREAM_COMMENT":
            await self.broadcast(data)
        elif t in CALL_TYPES:
            await self.on_call(conn, data, t)
        elif t in RTC_TYPES:
            tgt = self.resolve(data.get("receiver_id") or "")
            if tgt and tgt != me:
                if not await self.deliver_call(tgt, data, data.get("call_id") or "") and tgt in self.call_queue:
                    self.queue_call_packet(tgt, data)
        elif t == "UPDATE_EPHEMERAL_SETTINGS":
            if data.get("receiver_id"):
                await self.deliver(data["receiver_id"], {
                    "type": "EPHEMERAL_SETTINGS_UPDATED", "conversation_id": data.get("conversation_id"),
                    "ephemeral_duration_ms": data.get("ephemeral_duration_ms", 0)})
        elif t == "CONVERSATION_READ":
            await self.echo_read(conn, data)
        elif t in ("FILE_REQUEST", "STATUSES_REQUEST", "LOOKUP_PHONE", "CONTACTS_REQUEST"):
            await self.on_web_query(conn, data, t)
        # types inconnus : ignorés silencieusement (compatibilité)

    # ---- HTTP / WebSocket ---------------------------------------------------------------------------
    async def ws_session(self, reader, writer, headers: dict):
        key = headers.get("sec-websocket-key", "")
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      "Sec-WebSocket-Accept: %s\r\n\r\n" % accept).encode())
        await writer.drain()
        conn = Conn(reader, writer)
        xff = headers.get("x-forwarded-for", "").split(",")[0].strip()
        peer = writer.get_extra_info("peername")
        conn.ip = xff or (peer[0] if peer else "?")
        self.all_conns.add(conn)
        try:
            while conn.alive:
                text = await conn.read_message()
                if text is None:
                    break
                try:
                    data = json.loads(text)
                    if not isinstance(data, dict):
                        continue
                except Exception:
                    continue
                try:
                    await self.dispatch(conn, data)
                except Exception as e:
                    log.exception("Erreur de traitement (%s) : %s", data.get("type"), e)
        except (asyncio.IncompleteReadError, ConnectionError, asyncio.TimeoutError):
            pass
        except Exception as e:
            log.warning("Socket fermée (%s) : %s", conn.uid, e)
        finally:
            uid = conn.uid
            self.all_conns.discard(conn)
            if conn.role == "sms_gateway":
                self.gateways.discard(conn)
                log.info("Passerelle SMS déconnectée : %s", conn.device_id)
            self.unregister(conn)
            await conn.close()
            if uid and conn.kind != "web" and not self.has_apk(uid):
                await self.deliver(uid, {"type": "DEVICE_STATUS", "phone_online": False}, kinds="web")
                await self.presence(uid, False)

    def http_reply(self, writer, status: str, ctype: str, body: bytes, extra: str = "",
                   cache: str = "no-store"):
        writer.write(("HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %d\r\nConnection: close\r\n"
                      "Access-Control-Allow-Origin: *\r\nCache-Control: %s\r\n%s\r\n"
                      % (status, ctype, len(body), cache, extra)).encode() + body)

    async def handle_client(self, reader, writer):
        try:
            line = await asyncio.wait_for(reader.readline(), 30)
            if not line:
                return
            parts = line.decode("latin1").split(" ")
            if len(parts) < 2:
                return
            method, target = parts[0], parts[1]
            headers: Dict[str, str] = {}
            while True:
                l = await asyncio.wait_for(reader.readline(), 30)
                if l in (b"\r\n", b"\n", b""):
                    break
                k, _, v = l.decode("latin1").partition(":")
                headers[k.strip().lower()] = v.strip()
            path = target.partition("?")[0]
            if headers.get("upgrade", "").lower() == "websocket" and (path == "/ws" or path.startswith("/ws/")):
                await self.ws_session(reader, writer, headers)
                return
            if method == "OPTIONS":
                self.http_reply(writer, "204 No Content", "text/plain", b"",
                                "Access-Control-Allow-Headers: *\r\nAccess-Control-Allow-Methods: GET, OPTIONS\r\n")
            elif path in ("/health", "/api/health"):
                body = json.dumps({"status": "online", "service": "dnk-drive-server", "version": VERSION,
                                   "storage": self.store.b.name, "online_users": len(self.conns),
                                   "known_users": len(self.users), "retention_days": CONF["retention_days"],
                                   "message_retention_days": CONF["message_retention_days"],
                                   "last_purge": self.last_purge, "fcm_last": self.fcm_last,
                                   "sms_gateways": len(self.gateway_alive()),
                                   "otp_channel": CONF.get("otp_channel"),
                                   "pending_writes": sum(1 for d in self.store.cache.values() if d["dirty"]),
                                   "last_flush_ok_s_ago": int(time.time() - self.store.last_flush_ok),
                                   "fcm": bool(self.gas and await run_blocking(self.gas.fcm)),
                                   "timestamp": now_ms()}).encode()
                self.http_reply(writer, "200 OK", "application/json; charset=utf-8", body)
            elif path in ("/", "/web", "/index.html") and CONF["web_enabled"]:
                self.http_reply(writer, "200 OK", "text/html; charset=utf-8", WEB_HTML.encode("utf-8"),
                                cache="no-cache")
            elif path == "/manifest.webmanifest" and CONF["web_enabled"]:
                self.http_reply(writer, "200 OK", "application/manifest+json; charset=utf-8",
                                build_manifest().encode("utf-8"), cache="no-cache")
            elif path == "/sw.js" and CONF["web_enabled"]:
                self.http_reply(writer, "200 OK", "application/javascript; charset=utf-8", SW_JS.encode("utf-8"),
                                "Service-Worker-Allowed: /\r\n", cache="no-cache")
            elif path in ICON_SPECS and CONF["web_enabled"]:
                body = await run_blocking(get_icon, path)
                self.http_reply(writer, "200 OK", "image/png", body, cache="public, max-age=86400")
            else:
                self.http_reply(writer, "404 Not Found", "text/plain; charset=utf-8", b"Not found")
            await writer.drain()
        except Exception as e:
            log.debug("client HTTP : %s", e)
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def keepalive_loop(self):
        while True:
            await asyncio.sleep(25)
            for c in list(self.all_conns):
                if time.time() - c.last_rx > 120:
                    log.info("Session inactive fermée (%s)", c.uid)
                    await c.close()
                else:
                    await c.ping()
            await self.sms_housekeeping()
            for uid in [u for u, q in self.call_queue.items() if q and time.time() - q[-1][0] > 90]:
                self.call_queue.pop(uid, None)


async def main():
    gas: Optional[GasClient] = None
    backend: Any = None
    local_root = None

    if CONF["gas_secret"]:
        gas = GasClient(CONF["gas_url"], CONF["gas_secret"])
        try:
            d = await run_blocking(gas.drive)
            log.info("GAS OK — Drive (%s)", d.get("auth_mode"))
            backend = DriveBackend(gas)
        except Exception as e:
            log.error("Configuration GAS/Drive inutilisable : %s", e)
    if backend is None:
        if not CONF["gas_secret"]:
            log.error("Aucun secret GAS : placez dnk_server.conf (ou msg.conf si vous avez renommé le fichier) à côté du "
                      "script, ou définissez DNK_GAS_SECRET. Dossier courant : %s", os.getcwd())
        if not CONF["allow_local_fallback"]:
            log.error("Drive indisponible : le serveur n'écrit JAMAIS de fichier sur place. Renseignez DNK_GAS_URL et "
                      "DNK_GAS_SECRET (secret affiché dans la page du GAS) et vérifiez la configuration Drive. "
                      "(Mode test local explicite : DNK_ALLOW_LOCAL_FALLBACK=1.)")
            sys.exit(1)
        local_root = os.path.abspath(CONF["local_dir"])
        os.makedirs(local_root, exist_ok=True)
        log.warning("MODE TEST LOCAL explicite : données écrites dans %s", local_root)
        backend = LocalBackend(os.path.join(local_root, "storage"))

    store = Store(backend, os.path.join(local_root, "journal.jsonl") if local_root else None, CONF["flush_interval"])
    try:
        await store.init()
    except Exception as e:
        msg = str(e)
        try:   # diagnostic : quels droits porte réellement le jeton fourni par le GAS ?
            tok = (await run_blocking(gas.drive)).get("access_token", "") if gas else ""
            ti = json.loads(urllib.request.urlopen("https://oauth2.googleapis.com/tokeninfo?access_token=" + urllib.parse.quote(tok), timeout=15).read())
            log.error("Droits du jeton GAS : %s", ti.get("scope", "?"))
        except Exception as e2:
            log.error("Diagnostic du jeton impossible : %s", e2)
        if "insufficient authentication scopes" in msg.lower() or "Insufficient Permission" in msg:
            log.error("Le jeton fourni par le GAS n'a pas l'autorisation Drive (scopes insuffisants).\n"
                      "  -> Dans l'éditeur Apps Script : exécutez la fonction authorizeDrive_ (ou setup), acceptez les "
                      "autorisations « Google Drive », puis Déployer > Gérer les déploiements > Modifier > Nouvelle version > Déployer.\n"
                      "  -> Vérifiez que le Code.gs déployé est la dernière version (celle qui contient authorizeDrive_).")
        else:
            log.error("Initialisation du stockage Drive impossible : %s", msg[:400])
        sys.exit(1)
    srv = Server(store, gas)
    await srv.load()

    server = await asyncio.start_server(srv.handle_client, CONF["host"], CONF["port"], limit=2 ** 20)
    log.info("DnK Messenger %s — stockage : %s — http://%s:%d  (WebSocket : /ws)",
             VERSION, backend.name.upper(), CONF["host"], CONF["port"])
    tasks = [asyncio.create_task(store.flush_loop()), asyncio.create_task(srv.keepalive_loop()),
             asyncio.create_task(srv.purge_loop())]
    if CONF["web_enabled"]:
        for ip in ICON_SPECS:  # préchauffage en arrière-plan (génération unique, ensuite en cache)
            tasks.append(asyncio.create_task(run_blocking(get_icon, ip)))
    try:
        async with server:
            await server.serve_forever()
    finally:
        for t in tasks:
            t.cancel()
        try:
            await store.flush()
        except Exception as e:
            log.error("Flush final : %s", e)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        log.info("Arrêt demandé.")
