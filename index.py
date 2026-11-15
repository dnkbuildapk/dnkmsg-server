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


VERSION = "5.0.0"
DEFAULT_GAS_URL = "https://script.google.com/macros/s/AKfycbxXuZVVG4VFZK5yCiuuRLJsT3PbyUwaXtgDhj2LTI3-ek2z9C-wERUoBiIPRzdvMKolNw/exec"

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
log = logging.getLogger("DnK")


# =============================================================================
#  CONFIGURATION LOCALE (aucun secret Drive/FCM ici : tout vient du GAS)
# =============================================================================
def load_conf() -> dict:
    conf: Dict[str, Any] = {
        "gas_url": DEFAULT_GAS_URL,
        "gas_secret": "",
        "host": "0.0.0.0",
        "port": 8080,
        "local_dir": "data_local",
        "flush_interval": 3.0,
        "allow_local_fallback": False,
        "web_enabled": True,
    }
    path = os.environ.get("DNK_CONF", "dnk_server.conf")
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                conf.update(json.load(f))
        except Exception as e:
            log.error("Fichier de configuration illisible (%s) : %s", path, e)
    env_map = {
        "DNK_GAS_URL": "gas_url", "DNK_GAS_SECRET": "gas_secret", "DNK_HOST": "host",
        "DNK_PORT": "port", "DNK_LOCAL_DIR": "local_dir", "DNK_FLUSH": "flush_interval",
    }
    for env, key in env_map.items():
        if os.environ.get(env):
            conf[key] = os.environ[env]
    if os.environ.get("DNK_ALLOW_LOCAL_FALLBACK") == "1":
        conf["allow_local_fallback"] = True
    if os.environ.get("DNK_WEB") == "0":
        conf["web_enabled"] = False
    conf["port"] = int(conf["port"])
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
        self.spool_dir = journal_path + ".spool"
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

    # -- blobs (fichiers, avatars) --------------------------------------------
    def put_blob(self, path: str, data: bytes):
        self.blobs[path] = data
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
                    for ext in (".bin", ".meta"):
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
        self.web_otp: Dict[str, dict] = {}
        self.web_sessions: Dict[str, Tuple[str, float]] = {}
        self.otp_requests: Dict[str, List[float]] = {}
        self.fcm_warned = 0.0
        self.counter = 0

    # ---- démarrage ----------------------------------------------------------
    async def load(self):
        self.users = await self.store.read("index/users.json", dict)
        self.fcm_tokens = await self.store.read("index/fcm_tokens.json", dict)
        for uid, u in self.users.items():
            self._index_phone(uid, u.get("phone", ""))
        log.info("Index chargé : %d utilisateur(s), %d jeton(s) FCM", len(self.users), len(self.fcm_tokens))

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
        return [u for u, s in self.conns.items() if s]

    # ---- envoi ---------------------------------------------------------------
    async def deliver(self, uid: str, data: dict) -> bool:
        """Envoi temps réel à toutes les sessions de l'utilisateur. True si au moins une a reçu."""
        uid = self.resolve(uid)
        socks = list(self.conns.get(uid, ()))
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
            out[k] = str(v)
        if out.get("message_type"):
            out["media_type"] = out["message_type"]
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
            if status == 200:
                log.info("FCM envoyé à %s", uid)
            elif status in (400, 404) and (b"UNREGISTERED" in resp or b"INVALID_ARGUMENT" in resp):
                log.info("Jeton FCM périmé supprimé pour %s", uid)
                self.fcm_tokens.pop(uid, None)
                await self.store.delkey("index/fcm_tokens.json", uid)
            else:
                log.warning("FCM HTTP %s : %s", status, resp[:200])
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
        new = {"phone": phone, "prenom": first, "nom": last, "handle": handle, "name": name,
               "first_seen": u.get("first_seen", now_ms()), "last_seen": now_ms()}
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

    # ---- persistance des messages ---------------------------------------------------
    def conv_key(self, ev: dict, me: str) -> str:
        rid = ev.get("receiver_id") or ""
        cid = ev.get("conversation_id") or ""
        if ev.get("is_group") or rid.startswith("group_") or cid.startswith("group_"):
            return rid if rid.startswith("group_") else (cid or rid)
        return ev.get("receiver_id") if ev.get("sender_id") == me else ev.get("sender_id")

    async def persist_message(self, ev: dict, participants: List[str]):
        """ev : événement RECEIVE_MESSAGE (avec éventuels fichiers en base64)."""
        mid = ev.get("message_id") or uuid.uuid4().hex
        ts = int(ev.get("created_at") or ev.get("timestamp") or now_ms())
        stored = {k: v for k, v in ev.items() if k not in HEAVY_KEYS}
        b64 = ev.get("file_base64")
        if b64 and isinstance(b64, str):
            ref = "users/%s/fichiers/%s_%s_%s" % (safe_name(ev.get("sender_id", "")), safe_name(mid),
                                                  secrets.token_hex(4), safe_name(ev.get("file_name") or "fichier"))
            try:
                self.store.put_blob(ref, base64.b64decode(b64))
                stored["file_ref"] = ref
            except Exception:
                log.warning("Fichier base64 invalide pour %s", mid)
        stored["type"] = "RECEIVE_MESSAGE"
        stored["message_id"] = mid
        stored["created_at"] = ts
        for uid in participants:
            key = self.conv_key(stored, uid)
            rec = {"event_id": mid, "type": "RECEIVE_MESSAGE", "user_id": uid, "conv": key,
                   "sender_id": stored.get("sender_id"), "receiver_id": stored.get("receiver_id"),
                   "timestamp": ts, "raw_json": json.dumps(stored, ensure_ascii=False)}
            await self.store.append("users/%s/messages/%s.json" % (safe_name(uid), day_of(ts)),
                                    rec, key="event_id")
            await self.update_conversation(uid, key, stored, incoming=(uid != stored.get("sender_id")))
        return stored

    async def update_conversation(self, uid: str, key: str, ev: dict, incoming: bool):
        if not key:
            return
        path = "users/%s/index/conversations.json" % safe_name(uid)
        convs = await self.store.read(path, dict)
        c = dict(convs.get(key, {}))
        is_group = bool(ev.get("is_group")) or key.startswith("group_")
        label = ev.get("content") or ("[%s]" % ev.get("message_type", "TEXT"))
        c.update({"id": key, "is_group": is_group, "last_message": str(label)[:200],
                  "last_ts": ev.get("created_at"), "last_sender": ev.get("sender_id")})
        if is_group:
            if ev.get("group_name"):
                c["name"] = ev["group_name"]
            if ev.get("member_ids"):
                c["members"] = ev["member_ids"]
        elif incoming and ev.get("sender_name"):
            c["name"] = ev["sender_name"]
        if incoming:
            c["unread"] = int(c.get("unread", 0)) + 1
        await self.store.setkey(path, key, c)

    async def queue_pending(self, uid: str, stored: dict):
        await self.store.append("users/%s/index/pending.json" % safe_name(uid), stored,
                                key="message_id", max_len=1000)

    async def flush_pending(self, conn: Conn, uid: str):
        path = "users/%s/index/pending.json" % safe_name(uid)
        items = await self.store.read(path, list)
        if not items:
            return
        batch = list(items)
        await self.store.set(path, [])
        log.info("Livraison de %d message(s) en attente à %s", len(batch), uid)
        for st in batch:
            ev = dict(st)
            ref = ev.get("file_ref")
            if ref and not ev.get("file_base64"):
                b = await self.store.get_blob(ref)
                if b:
                    ev["file_base64"] = base64.b64encode(b).decode()
            if not await conn.send(ev):
                await self.queue_pending(uid, st)

    # ---- historique / restauration -------------------------------------------------------
    async def collect_events(self, uid: str, conv: Optional[str] = None, before: int = 0,
                             limit: int = 1000) -> List[dict]:
        base = "users/%s/messages" % safe_name(uid)
        names = [n for n in await self.store.list_dir(base) if n.endswith(".json")]
        out: List[dict] = []
        deleted: Set[str] = set()
        for n in sorted(names, reverse=True):
            events = await self.store.read("%s/%s" % (base, n), list)
            for e in reversed(events):
                if e.get("type") == "MESSAGE_DELETED":
                    deleted.add(e.get("target_id"))
                    continue
                if e.get("event_id") in deleted:
                    continue
                if conv and e.get("conv") != conv:
                    continue
                if before and e.get("timestamp", 0) >= before:
                    continue
                out.append(e)
            if len(out) >= limit:
                break
        out.sort(key=lambda e: e.get("timestamp", 0), reverse=True)
        return out[:limit]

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
            events = list(reversed(await self.collect_events(actual, limit=1000)))
        return {"type": "ACCOUNT_RESTORE_RESPONSE", "target_user_id": requested,
                "user_id": actual or requested, "is_blocked": False, "block_reason": "",
                "profile": profile, "events_count": len(events), "events": events,
                "timestamp": now_ms()}

    # ---- appels -------------------------------------------------------------------------
    async def log_call(self, call_id: str, data: dict, status: str):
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
                   "started_at": now_ms(), "participants": [p for p in parts if p]}
            self.calls[call_id] = rec
        rec["status"] = status
        rec["updated_at"] = now_ms()
        if status in ("ended", "accepted") and "answered_at" not in rec and status == "accepted":
            rec["answered_at"] = now_ms()
        if status == "ended" and rec.get("answered_at"):
            rec["duration_s"] = int((now_ms() - rec["answered_at"]) / 1000)
        for p in rec["participants"]:
            await self.store.setkey("users/%s/appels/journal.json" % safe_name(p), call_id, rec)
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
</style>
</head>
<body>

<!-- ===================== CONNEXION ===================== -->
<div id="login">
  <div class="lcard">
    <div class="logo"><svg viewBox="0 0 64 64"><path d="M14 16h36v26H31l-9 9v-9h-8z"/></svg></div>
    <h1>DnK Messenger</h1>
    <p id="lsub">Version web — connectez-vous avec le numéro de votre téléphone.</p>
    <div id="l1">
      <input id="phone" class="field" type="tel" inputmode="tel" autocomplete="tel" placeholder="Numéro (ex. 06 123 45 67)">
      <button id="bSend" class="btn">Recevoir le code</button>
      <div class="hint">Un code à 6 chiffres sera envoyé dans l'application DnK Messenger de votre téléphone.</div>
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
  loginPhone:'',typingT:null
};

/* =========================== WebSocket =========================== */
function wsUrl(){return (location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws';}
function connect(){
  if(S.ws&&(S.ws.readyState===0||S.ws.readyState===1))return;
  var ws=new WebSocket(wsUrl());S.ws=ws;
  ws.onopen=function(){
    S.open=true;S.retry=0;
    if(S.token&&S.uid)sendAuth();
    clearInterval(S.hb);S.hb=setInterval(function(){send({type:'PING'});},20000);
    pendingLoginAction();
  };
  ws.onmessage=function(e){var d;try{d=JSON.parse(e.data);}catch(x){return;}onMsg(d);};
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
      $('lsub').textContent='Entrez le code reçu dans votre application DnK Messenger.';break;
    case 'WEB_LOGIN_ERROR':
      $('bSend').disabled=false;$('bVerify').disabled=false;lerr(d.error);break;
    case 'WEB_LOGIN_OK':
      S.uid=d.user_id;S.token=d.token;S.me=d.profile||S.me;
      store('dnk_uid',S.uid);store('dnk_tok',S.token);store('dnk_me',JSON.stringify(S.me));
      sendAuth();break;
    case 'AUTH_SUCCESS':
      S.authed=true;setConn(true);
      if(!$('app').classList.contains('hide')){refreshAll();}else{enterApp();}
      break;
    case 'AUTH_FAILED':
      if(d.reason==='WEB_SESSION'){logout(true);}break;
    case 'RECEIVE_MESSAGE':case 'ADMIN_SYSTEM_MESSAGE':onIncoming(d);break;
    case 'MESSAGE_SENT':setStatus(d.message_id,'sent');break;
    case 'MESSAGE_DELIVERED':setStatus(d.message_id,'delivered');break;
    case 'MESSAGE_READ':setStatus(d.message_id,'read');break;
    case 'MESSAGE_DELETED':removeMsg(d.message_id);break;
    case 'USER_ONLINE':case 'USER_OFFLINE':presence(d);break;
    case 'TYPING':case 'USER_TYPING':onTyping(d);break;
    case 'NEW_STATUS':if(S.tab==='status')loadStatuses();break;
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
function loadConvs(){
  return req('CONVERSATIONS_REQUEST').then(function(r){
    (r.conversations||[]).forEach(function(c){
      var old=S.convs[c.id]||{};S.convs[c.id]=Object.assign({},old,c);
    });
    renderList();
  }).catch(function(){});
}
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
  list.push(ev);touchConv(key,ev,true);
  send({type:'MESSAGE_DELIVERED',message_id:ev.message_id,sender_id:ev.sender_id,delivered_at:Date.now()});
  if(S.cur===key&&!document.hidden){
    appendMsg(ev);markRead(key,[ev]);
  }else{
    notify(convName(S.convs[key]),ev.content||'[Fichier]');
  }
  renderList();
}
function markRead(key,evs){
  var c=S.convs[key];if(c&&c.unread){c.unread=0;send({type:'CONVERSATION_READ',conversation_id:key});}
  evs.forEach(function(m){
    if(m.sender_id!==S.uid&&m.sender_id!=='dnk_system')
      send({type:'READ_RECEIPT',message_id:m.message_id,sender_id:m.sender_id,reader_id:S.uid,conversation_id:key});
  });
  renderList();
}
function setStatus(id,st){
  var rank={sending:0,sent:1,delivered:2,read:3};
  for(var k in S.msgs){S.msgs[k].forEach(function(m){
    if(m.message_id===id&&(rank[st]||0)>(rank[m.status||'sent']||0)){m.status=st;var el=document.querySelector('[data-mid="'+id+'"] .tk');if(el)paintTick(el,st);}
  });}
}
function removeMsg(id){for(var k in S.msgs){S.msgs[k]=S.msgs[k].filter(function(m){return m.message_id!==id;});}if(S.cur)renderMsgs();}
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
  if(!S.loaded[key]){
    req('HISTORY_REQUEST',{conversation_id:key,limit:50}).then(function(r){
      S.loaded[key]=true;mergeHistory(key,r.messages||[]);if(S.cur===key){renderMsgs();markRead(key,S.msgs[key]||[]);}
    }).catch(function(){toast('Historique indisponible');});
  }else markRead(key,S.msgs[key]||[]);
  renderList();$('txt').focus();
}
function mergeHistory(key,arr){
  var list=S.msgs[key]=S.msgs[key]||[];
  arr.forEach(function(m){if(!list.some(function(x){return x.message_id===m.message_id;}))list.push(m);});
  list.sort(function(a,b){return (a.created_at||0)-(b.created_at||0);});
}
function renderMsgs(){
  var box=$('msgs');box.textContent='';
  var list=(S.msgs[S.cur]||[]).slice().sort(function(a,b){return (a.created_at||0)-(b.created_at||0);});
  if(list.length>=50){box.appendChild(h('button',{id:'more',text:'Charger les messages précédents',onclick:loadMore}));}
  var last='';
  list.forEach(function(m){var dy=fmtDay(m.created_at);if(dy!==last){box.appendChild(h('div',{class:'day',text:dy}));last=dy;}box.appendChild(msgEl(m));});
  box.scrollTop=box.scrollHeight;
}
function loadMore(){
  var list=S.msgs[S.cur]||[];if(!list.length)return;
  var oldest=Math.min.apply(null,list.map(function(m){return m.created_at||Date.now();}));
  var key=S.cur;
  req('HISTORY_REQUEST',{conversation_id:key,before:oldest,limit:50}).then(function(r){
    if(!(r.messages||[]).length){toast('Début de la conversation');var b=$('more');if(b)b.remove();return;}
    mergeHistory(key,r.messages);if(S.cur===key){var sh=$('msgs').scrollHeight;renderMsgs();$('msgs').scrollTop=$('msgs').scrollHeight-sh;}
  });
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
  var src=m.file_base64?dataUrl(m):(m.file_ref&&S.files[m.file_ref]);
  if(t==='PHOTO'){
    if(src)el.appendChild(h('img',{class:'pic',src:src,onclick:function(){$('vimg').src=src;show($('viewer'),true);}}));
    else{el.appendChild(h('div',{class:'file',text:'🖼 Photo…'}));fetchFile(m,el);}
  }else if(t==='AUDIO'){
    if(src)el.appendChild(h('audio',{controls:'',src:src}));
    else{el.appendChild(h('div',{class:'file',text:'🎤 Message vocal…'}));fetchFile(m,el);}
  }else if(t==='DOCUMENT'){
    var a=h('div',{class:'file'},[h('span',{text:'📄 '+(m.file_name||'Document')})]);
    if(src){a.appendChild(h('a',{href:src,download:m.file_name||'fichier',text:'Télécharger',style:'color:var(--blue);margin-left:auto'}));}
    else if(m.file_ref){a.appendChild(h('button',{text:'Charger',style:'color:var(--blue);margin-left:auto',onclick:function(){fetchFile(m,el,true);}}));}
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
function fetchFile(m,el,force){
  if(!m.file_ref||m._fetching)return;m._fetching=true;
  req('FILE_REQUEST',{file_ref:m.file_ref}).then(function(r){
    if(!r.data_base64){m._fetching=false;return;}
    S.files[m.file_ref]='data:'+(m.mime_type||'application/octet-stream')+';base64,'+r.data_base64;
    if(S.cur)renderMsgs();
  }).catch(function(){m._fetching=false;});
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
  var list=S.msgs[S.cur]=S.msgs[S.cur]||[];list.push(local);
  touchConv(S.cur,local,false);
  if(!send(m)){toast('Hors ligne — le message sera envoyé à la reconnexion');}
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
      var c=S.convs[r.user_id]||{id:r.user_id,unread:0};c.name=r.name||r.phone||r.user_id;c.online=r.online;S.convs[r.user_id]=c;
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
    closeModal();openConv(gid);toast('Envoyez un premier message pour inviter les membres.');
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
  req('STATUSES_REQUEST').then(function(r){S.statuses=r.statuses||[];if(S.tab==='status')renderStatuses();});
}
function renderStatuses(){
  var box=$('list');box.textContent='';
  if(!S.statuses.length){box.appendChild(h('div',{class:'empty',text:'Aucun statut actif. Appuyez sur + pour publier.'}));return;}
  S.statuses.slice().sort(function(a,b){return b.created_at-a.created_at;}).forEach(function(s){
    var name=s.author_id===S.uid?'Mon statut':((S.convs[s.author_id]||{}).name||s.author_name||s.author_id);
    box.appendChild(h('div',{class:'row',onclick:function(){viewStatus(s,name);}},[
      avatarEl(name),h('div',{class:'rb'},[h('div',{class:'rt'},[h('b',{text:name}),h('span',{text:fmtList(s.created_at)})]),
      h('div',{class:'rs'},[h('div',{text:s.content||'['+(s.status_type||'media')+']'})])])]));
  });
}
function viewStatus(s,name){
  var body=[h('h3',{text:name})];
  if(s.status_type==='TEXT'||!s.file_ref){
    var d=h('div',{class:'stbg',text:s.content||''});d.style.background=s.background_color_hex||'#0F766E';body.push(d);
  }else{
    var holder=h('div',{class:'stbg',text:'Chargement…'});holder.style.background='#222';body.push(holder);
    req('FILE_REQUEST',{file_ref:s.file_ref}).then(function(r){
      holder.textContent='';holder.style.padding='0';
      holder.appendChild(h('img',{src:'data:'+(s.mime_type||'image/jpeg')+';base64,'+r.data_base64,style:'max-width:100%;border-radius:16px'}));
    });
    if(s.content)body.push(h('div',{text:s.content}));
  }
  body.push(h('button',{class:'btn sec',text:'Fermer',onclick:closeModal}));
  openModal(body);
  if(s.author_id!==S.uid)send({type:'STATUS_VIEWED',status_id:s.status_id,author_id:s.author_id,viewer_id:S.uid,timestamp:Date.now()});
}
function newStatusSheet(){
  var colors=['#0F766E','#1D4ED8','#7C3AED','#BE123C','#B45309','#334155'],col=colors[0];
  var ta=h('textarea',{class:'field',rows:'4',placeholder:'Écrivez votre statut…'});
  var prev=h('div',{class:'chips'});
  colors.forEach(function(c){var b=h('span',{class:'chip',text:'   ',style:'background:'+c+';cursor:pointer',onclick:function(){col=c;}});prev.appendChild(b);});
  var err=h('div',{class:'err'});
  var post=h('button',{class:'btn',text:'Publier',onclick:function(){
    if(!ta.value.trim()){err.textContent='Texte requis.';return;}
    send({type:'POST_STATUS',status_id:uuid(),author_id:S.uid,author_name:S.me.name,status_type:'TEXT',content:ta.value.trim(),
      background_color_hex:col,allow_download:false,created_at:Date.now(),expires_at:Date.now()+864e5});
    closeModal();setTimeout(loadStatuses,600);toast('Statut publié');
  }});
  openModal([h('h3',{text:'Nouveau statut'}),ta,prev,post,err,h('button',{class:'btn sec',text:'Annuler',onclick:closeModal})]);
}
function loadCalls(){req('CALLS_REQUEST').then(function(r){S.calls=r.calls||[];if(S.tab==='calls')renderCalls();});}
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
    h('div',{class:'hint',text:'Le profil (nom, photo) se modifie depuis l\'application sur votre téléphone.'})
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
function refreshAll(){loadConvs().then(function(){if(S.cur){S.loaded[S.cur]=false;openConv(S.cur);}});}
function logout(expired){
  store('dnk_uid',null);store('dnk_tok',null);store('dnk_me',null);
  S.uid=null;S.token=null;S.authed=false;S.convs={};S.msgs={};S.loaded={};S.cur=null;
  if(C)endCall(false);
  show($('app'),false);show($('login'),true);show($('l1'),true);show($('l2'),false);
  $('bSend').disabled=false;$('bVerify').disabled=false;$('code').value='';
  $('lsub').textContent='Version web — connectez-vous avec le numéro de votre téléphone.';
  lerr(expired?'Session expirée : reconnectez-vous.':'');
  try{S.ws&&S.ws.close();}catch(e){}
}

/* =========================== événements UI =========================== */
$('bSend').onclick=doLoginRequest;
$('phone').addEventListener('keydown',function(e){if(e.key==='Enter')doLoginRequest();});
$('bVerify').onclick=doVerify;
$('code').addEventListener('keydown',function(e){if(e.key==='Enter')doVerify();});
$('bBack').onclick=function(){show($('l1'),true);show($('l2'),false);lerr('');$('bSend').disabled=false;};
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
    show($('login'),false);
  }
  connect();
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

    # ---- utilitaires --------------------------------------------------------
    def members_of(self, data: dict) -> List[str]:
        return [m.strip() for m in (data.get("member_ids") or "").split(",") if m.strip()]

    async def save_group(self, uid: str, gid: str, name: str, members: List[str]):
        path = "users/%s/groupes/groupes.json" % safe_name(uid)
        cur = (await self.store.read(path, dict)).get(gid, {})
        if cur.get("name") == name and cur.get("members") == members:
            return
        await self.store.setkey(path, gid, {"id": gid, "name": name, "members": members, "updated_at": now_ms()})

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
            sess = self.web_sessions.get(data.get("web_token") or "")
            if not sess or sess[0] != uid or sess[1] < time.time():
                await conn.send({"type": "AUTH_FAILED", "reason": "WEB_SESSION"})
                return
            conn.kind = "web"
        first = uid not in self.conns or not self.conns[uid]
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
        await self.flush_pending(conn, uid)
        await self.flush_call_queue(conn, uid)

    # ---- connexion web par code (OTP livré dans l'APK) -----------------------------------
    async def web_login_request(self, conn: Conn, data: dict):
        uid = self.known_account(uid_from_phone(data.get("phone", "")))
        if not uid:
            await conn.send({"type": "WEB_LOGIN_ERROR",
                             "error": "Numéro inconnu. Ouvrez d'abord l'application DnK Messenger sur votre téléphone."})
            return
        hist = [t for t in self.otp_requests.get(uid, []) if time.time() - t < 600]
        if len(hist) >= 3:
            await conn.send({"type": "WEB_LOGIN_ERROR", "error": "Trop de demandes. Réessayez dans quelques minutes."})
            return
        hist.append(time.time())
        self.otp_requests[uid] = hist
        code = "%06d" % secrets.randbelow(1000000)
        self.web_otp[uid] = {"hash": hashlib.sha256(code.encode()).hexdigest(), "exp": time.time() + 300, "tries": 0}
        ev = {"type": "ADMIN_SYSTEM_MESSAGE", "message_id": "sys_" + uuid.uuid4().hex, "conversation_id": SYSTEM_ID,
              "sender_id": SYSTEM_ID, "sender_name": "DnK Messenger", "receiver_id": uid, "message_type": "TEXT",
              "content": "Code de connexion web : %s (valable 5 minutes). Ne le communiquez à personne." % code,
              "created_at": now_ms(), "timestamp": now_ms()}
        sent = await self.deliver(uid, ev)
        if not sent and await self.has_push(uid):
            asyncio.create_task(self.push_fcm(uid, ev))
            sent = True
        if not sent:
            await conn.send({"type": "WEB_LOGIN_ERROR",
                             "error": "Votre téléphone est hors ligne : ouvrez l'application puis réessayez."})
            return
        log.info("Code web envoyé à %s", uid)
        await conn.send({"type": "WEB_LOGIN_CODE_SENT"})

    async def web_login_verify(self, conn: Conn, data: dict):
        uid = self.known_account(uid_from_phone(data.get("phone", "")))
        o = self.web_otp.get(uid or "")
        if not uid or not o or o["exp"] < time.time():
            await conn.send({"type": "WEB_LOGIN_ERROR", "error": "Code expiré. Demandez-en un nouveau."})
            return
        o["tries"] += 1
        if o["tries"] > 5:
            self.web_otp.pop(uid, None)
            await conn.send({"type": "WEB_LOGIN_ERROR", "error": "Trop d'essais. Demandez un nouveau code."})
            return
        given = hashlib.sha256(str(data.get("code", "")).strip().encode()).hexdigest()
        if not secrets.compare_digest(given, o["hash"]):
            await conn.send({"type": "WEB_LOGIN_ERROR", "error": "Code incorrect."})
            return
        self.web_otp.pop(uid, None)
        token = secrets.token_urlsafe(24)
        self.web_sessions[token] = (uid, time.time() + 12 * 3600)
        for t in [t for t, (_, e) in self.web_sessions.items() if e < time.time()]:
            self.web_sessions.pop(t, None)
        u = self.users.get(uid, {})
        await conn.send({"type": "WEB_LOGIN_OK", "user_id": uid, "token": token,
                         "profile": {"name": u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip(),
                                     "phone": u.get("phone", ""), "handle": u.get("handle", "")}})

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
            participants = [me] + targets
            if gid:
                for p in participants:
                    await self.save_group(p, gid, data.get("group_name") or "", members)
        else:
            rid = self.resolve(data.get("receiver_id") or "")
            if not rid:
                return
            ev["receiver_id"] = rid
            targets = [rid]
            participants = [me, rid]
        stored = await self.persist_message(ev, participants)
        queued = False
        for t in targets:
            ev_t = dict(ev)
            if not await self.deliver(t, ev_t):
                queued = True
                await self.queue_pending(t, stored)
                asyncio.create_task(self.push_fcm(t, ev_t))
        await conn.send({"type": "MESSAGE_SENT", "message_id": mid, "status": "SENT", "queued": queued})

    async def on_delete_message(self, conn: Conn, data: dict):
        me = conn.uid
        mid = data.get("message_id")
        ev = {"type": "MESSAGE_DELETED", "message_id": mid, "conversation_id": data.get("conversation_id")}
        targets = [self.resolve(data["receiver_id"])] if data.get("receiver_id") else self.members_of(data)
        targets = [t for t in targets if t and t != me]
        for p in [me] + targets:
            await self.store.append("users/%s/messages/%s.json" % (safe_name(p), day_of(now_ms())),
                                    {"event_id": "del_%s_%s" % (mid, safe_name(p)), "type": "MESSAGE_DELETED",
                                     "target_id": mid, "timestamp": now_ms()}, key="event_id")
        for t in targets:
            await self.deliver(t, ev)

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
                "file_size": data.get("file_size"),
                "background_color_hex": data.get("background_color_hex", "#0F766E"),
                "allow_download": data.get("allow_download", False),
                "created_at": created, "expires_at": data.get("expires_at", created + 86400000)}
            stored = {k: v for k, v in ev.items() if k not in HEAVY_KEYS}
            if ev.get("file_base64"):
                ref = "users/%s/statuts/%s_%s" % (safe_name(me), safe_name(sid), safe_name(ev.get("file_name") or "media"))
                try:
                    self.store.put_blob(ref, base64.b64decode(ev["file_base64"]))
                    stored["file_ref"] = ref
                except Exception:
                    pass
            await self.store.append("users/%s/statuts/statuts.json" % safe_name(me), stored, key="status_id", max_len=200)
            await self.broadcast(ev, exclude=me)
        else:  # DELETE_STATUS / STATUS_DELETED
            sid = data.get("status_id")
            path = "users/%s/statuts/statuts.json" % safe_name(me)
            cur = await self.store.read(path, list)
            await self.store.set(path, [s for s in cur if s.get("status_id") != sid])
            await self.broadcast({"type": "DELETE_STATUS", "status_id": sid, "author_id": me}, exclude=me)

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
            await self.log_call(cid, data, "ringing")
            any_wait = False
            for tgt in targets:
                d = dict(data)
                d["receiver_id"] = tgt if not group else data.get("receiver_id")
                if await self.deliver(tgt, d):
                    any_wait = True
                    continue
                self.queue_call_packet(tgt, d)
                if await self.has_push(tgt):
                    any_wait = True
                    asyncio.create_task(self.push_fcm(tgt, d))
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
        for tgt in targets:
            tgt = self.resolve(tgt)
            if t in ("CALL_END", "CALL_CANCEL", "CALL_REJECT"):
                self.call_queue.pop(tgt, None)
            await self.deliver(tgt, data)

    # ---- requêtes spécifiques au client web ---------------------------------------------------
    async def on_web_query(self, conn: Conn, data: dict, t: str):
        me = conn.uid
        rid = data.get("request_id")
        if t == "CONVERSATIONS_REQUEST":
            convs = await self.store.read("users/%s/index/conversations.json" % safe_name(me), dict)
            items = sorted(convs.values(), key=lambda c: c.get("last_ts") or 0, reverse=True)
            for c in items:
                if not c.get("is_group"):
                    u = self.users.get(c["id"], {})
                    c["name"] = u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip() \
                        or c.get("name") or u.get("phone") or c["id"]
                    c["online"] = c["id"] in self.conns
            await conn.send({"type": "CONVERSATIONS_RESPONSE", "request_id": rid, "conversations": items})
        elif t == "HISTORY_REQUEST":
            evs = await self.collect_events(me, conv=data.get("conversation_id"),
                                            before=int(data.get("before") or 0), limit=min(int(data.get("limit") or 50), 200))
            msgs = []
            for e in evs:
                try:
                    msgs.append(json.loads(e["raw_json"]))
                except Exception:
                    pass
            await conn.send({"type": "HISTORY_RESPONSE", "request_id": rid,
                             "conversation_id": data.get("conversation_id"), "messages": msgs})
        elif t == "FILE_REQUEST":
            ref = str(data.get("file_ref") or "")
            if not re.match(r"^users/[^/]+/(fichiers|statuts)/[^/]+$", ref) or ".." in ref:
                return
            b = await self.store.get_blob(ref)
            await conn.send({"type": "FILE_RESPONSE", "request_id": rid, "file_ref": ref,
                             "data_base64": base64.b64encode(b).decode() if b else ""})
        elif t == "STATUSES_REQUEST":
            convs = await self.store.read("users/%s/index/conversations.json" % safe_name(me), dict)
            out = []
            for pid in [k for k, c in convs.items() if not c.get("is_group")] + [me]:
                for s in await self.store.read("users/%s/statuts/statuts.json" % safe_name(pid), list):
                    if (s.get("expires_at") or 0) > now_ms():
                        out.append(s)
            await conn.send({"type": "STATUSES_RESPONSE", "request_id": rid, "statuses": out})
        elif t == "CALLS_REQUEST":
            j = await self.store.read("users/%s/appels/journal.json" % safe_name(me), dict)
            items = sorted(j.values(), key=lambda r: r.get("started_at") or 0, reverse=True)[:100]
            await conn.send({"type": "CALLS_RESPONSE", "request_id": rid, "calls": items})
        elif t == "LOOKUP_PHONE":
            uid = self.known_account(uid_from_phone(data.get("phone", "")))
            if not uid:
                await conn.send({"type": "LOOKUP_RESPONSE", "request_id": rid, "found": False})
            else:
                u = self.users[uid]
                await conn.send({"type": "LOOKUP_RESPONSE", "request_id": rid, "found": True, "user_id": uid,
                                 "name": u.get("name") or ("%s %s" % (u.get("prenom", ""), u.get("nom", ""))).strip(),
                                 "phone": u.get("phone", ""), "handle": u.get("handle", ""), "online": uid in self.conns})
        elif t == "CONVERSATION_READ":
            path = "users/%s/index/conversations.json" % safe_name(me)
            c = (await self.store.read(path, dict)).get(data.get("conversation_id"))
            if c and c.get("unread"):
                c = dict(c, unread=0)
                await self.store.setkey(path, c["id"], c)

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
        elif t == "WEB_LOGIN_REQUEST":
            await self.web_login_request(conn, data)
        elif t == "WEB_LOGIN_VERIFY":
            await self.web_login_verify(conn, data)
        elif not me:
            await conn.send({"type": "AUTH_REQUIRED"})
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
            if s and self.resolve(s) != me:
                await self.send_to_user(s, {"type": "MESSAGE_DELIVERED", "message_id": data.get("message_id"),
                                            "receiver_id": me, "delivered_at": data.get("delivered_at", now)})
        elif t == "READ_RECEIPT":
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
                if not await self.deliver(tgt, data) and tgt in self.call_queue:
                    self.queue_call_packet(tgt, data)
        elif t == "UPDATE_EPHEMERAL_SETTINGS":
            if data.get("receiver_id"):
                await self.deliver(data["receiver_id"], {
                    "type": "EPHEMERAL_SETTINGS_UPDATED", "conversation_id": data.get("conversation_id"),
                    "ephemeral_duration_ms": data.get("ephemeral_duration_ms", 0)})
        elif t in ("CONVERSATIONS_REQUEST", "HISTORY_REQUEST", "FILE_REQUEST", "STATUSES_REQUEST",
                   "CALLS_REQUEST", "LOOKUP_PHONE", "CONVERSATION_READ"):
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
            self.unregister(conn)
            await conn.close()
            if uid and uid not in self.conns:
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
                                   "known_users": len(self.users),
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
            for uid in [u for u, q in self.call_queue.items() if q and time.time() - q[-1][0] > 90]:
                self.call_queue.pop(uid, None)


async def main():
    gas: Optional[GasClient] = None
    local_root = os.path.abspath(CONF["local_dir"])
    os.makedirs(local_root, exist_ok=True)
    backend: Any = None

    if CONF["gas_secret"]:
        gas = GasClient(CONF["gas_url"], CONF["gas_secret"])
        try:
            d = await run_blocking(gas.drive)
            log.info("GAS OK — Drive (%s)", d.get("auth_mode"))
            backend = DriveBackend(gas)
        except Exception as e:
            log.error("Configuration GAS/Drive inutilisable : %s", e)
            if not CONF["allow_local_fallback"]:
                log.error("Arrêt. Corrigez la configuration dans la page du GAS (ou DNK_ALLOW_LOCAL_FALLBACK=1 pour tester en local).")
                sys.exit(1)
    else:
        log.warning("DNK_GAS_SECRET absent : mode LOCAL (données dans %s). Le secret est affiché dans la page du GAS.", local_root)
    if backend is None:
        backend = LocalBackend(os.path.join(local_root, "storage"))

    store = Store(backend, os.path.join(local_root, "journal.jsonl"), CONF["flush_interval"])
    await store.init()
    srv = Server(store, gas)
    srv.all_conns = set()
    await srv.load()

    server = await asyncio.start_server(srv.handle_client, CONF["host"], CONF["port"], limit=2 ** 20)
    log.info("DnK Messenger %s — stockage : %s — http://%s:%d  (WebSocket : /ws)",
             VERSION, backend.name.upper(), CONF["host"], CONF["port"])
    tasks = [asyncio.create_task(store.flush_loop()), asyncio.create_task(srv.keepalive_loop())]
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
