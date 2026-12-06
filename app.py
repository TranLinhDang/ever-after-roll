"""Ever After Roll's Python WSGI application."""

import argparse
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
from contextlib import contextmanager
from datetime import date, datetime, timezone
from email import policy
from email.parser import BytesParser
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from urllib.parse import parse_qs
from wsgiref.simple_server import make_server

ROOT = Path(__file__).resolve().parent
MAX_IMAGE = 5_000_000
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/qrcode.js": ("vendor/qrcode.js", "text/javascript; charset=utf-8"),
    "/cover.jpg": ("cover.jpg", "image/jpeg"),
}
PRIVACY_HEADERS = [
    ("Cache-Control", "no-store"),
    ("Referrer-Policy", "no-referrer"),
    ("X-Content-Type-Options", "nosniff"),
    ("X-Robots-Tag", "noindex, nofollow"),
    ("Content-Security-Policy",
     "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; "
     "style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; "
     "frame-ancestors 'self'; form-action 'self'"),
]


class RequestError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def token():
    return secrets.token_hex(16)


def valid_token(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{32}", value) is not None


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def clean(value, limit):
    return value.strip()[:limit] if isinstance(value, str) else ""


def utc_string(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def utc_now():
    return utc_string(datetime.now(timezone.utc))


def settings(data):
    title = clean(data.get("title"), 75)
    day = data.get("date")
    try:
        if not title or not isinstance(day, str) or date.fromisoformat(day).isoformat() != day:
            raise ValueError()
    except ValueError:
        raise RequestError("Enter your names and wedding date.") from None

    value = data.get("shots")
    if isinstance(value, bool) or not re.fullmatch(r"[0-9]{1,3}", str(value)):
        raise RequestError("Choose a shot limit between 1 and 100.")
    shots = int(value)
    if not 1 <= shots <= 100:
        raise RequestError("Choose a shot limit between 1 and 100.")

    result = {
        "title": title, "venue": clean(data.get("venue"), 85), "date": day, "shots": shots,
        "visibility": "own" if data.get("visibility") == "own" else "shared",
    }
    for key in ("ends", "reveal"):
        value = data.get(key)
        result[key] = ""
        if value not in (None, ""):
            try:
                moment = datetime.fromisoformat(value)
                if moment.tzinfo is None:
                    raise ValueError()
                result[key] = utc_string(moment)
            except (TypeError, ValueError, OverflowError):
                raise RequestError("Choose valid closing and reveal times.") from None
    return result


def roll_open(config):
    return not config["ends"] or utc_now() < config["ends"]


def revealed(config):
    return not config["reveal"] or utc_now() >= config["reveal"]


def photo_visible(config, role, guest, photo):
    return role == "host" or (
        role == "guest" and revealed(config)
        and (config["visibility"] == "shared" or photo["by"] == guest)
    )


def viewer(environ, state):
    cookies = SimpleCookie()
    try:
        cookies.load(environ.get("HTTP_COOKIE", ""))
    except CookieError:
        return None, None
    host = cookies.get("roll_host")
    if host and valid_token(host.value) and hmac.compare_digest(digest(host.value), state["hostHash"]):
        return "host", None
    guest = cookies.get("roll_guest")
    if guest and valid_token(guest.value) and guest.value in state["guests"]:
        return "guest", guest.value
    return None, None


def session(name, value, origin, lifetime=31_536_000):
    secure = "; Secure" if origin.startswith("https://") else ""
    return ("Set-Cookie", f"{name}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={lifetime}{secure}")


def request_body(environ, limit):
    try:
        length = int(environ.get("CONTENT_LENGTH") or 0)
    except ValueError:
        raise RequestError("We could not read that submission.") from None
    if length < 0 or length > limit:
        raise RequestError("That submission is too large.", 413)
    return environ["wsgi.input"].read(length)


def request_json(environ):
    try:
        value = json.loads(request_body(environ, 10_000))
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except (ValueError, UnicodeError):
        raise RequestError("We could not read that submission.") from None


def upload(environ):
    content_type = environ.get("CONTENT_TYPE", "")
    if not content_type.lower().startswith("multipart/form-data") or "\n" in content_type or "\r" in content_type:
        raise RequestError("We could not read that upload.")
    body = request_body(environ, MAX_IMAGE + 30_000)
    message = BytesParser(policy=policy.default).parsebytes(
        b"Content-Type: " + content_type.encode("latin-1") + b"\r\n\r\n" + body
    )
    if not message.is_multipart() or message.defects:
        raise RequestError("We could not read that upload.")
    photo = None
    note = ""
    upload_id = None
    for part in message.iter_parts():
        if part.get_content_disposition() != "form-data":
            continue
        field = part.get_param("name", header="Content-Disposition")
        payload = part.get_payload(decode=True)
        if field == "message" and payload is not None:
            note = clean(payload.decode("utf-8", errors="replace"), 700)
        if field == "uploadId" and payload is not None:
            upload_id = payload.decode("ascii", errors="replace")
        if field == "file" and payload:
            if len(payload) > MAX_IMAGE:
                raise RequestError("Choose a photo smaller than 5 MB.", 413)
            if part.get_content_type() != "image/jpeg" or not payload.startswith(b"\xff\xd8\xff"):
                raise RequestError("Choose a readable JPEG photo.")
            photo = payload
    return photo, note, upload_id


def response_json(value, status=200, headers=()):
    return status, "application/json; charset=utf-8", json.dumps(value).encode("utf-8"), headers


def public_entries(entries):
    return [{key: value for key, value in entry.items() if key != "by"} for entry in entries]


def wedding_view(state, role, guest, invite, setup_allowed, needs_code):
    if state is None:
        return {"exists": False, "setup": setup_allowed, "setupCode": needs_code}
    config = state["config"]
    if role is None:
        can_join = invite == state["invite"]
        return {"exists": True, "canJoin": can_join, "config": config if can_join else None}
    host = role == "host"
    result = {
        "exists": True, "role": role, "config": config,
        "open": roll_open(config), "revealed": revealed(config), "remaining": None,
        "photos": public_entries(photo for photo in state["photos"] if photo_visible(config, role, guest, photo)),
        "notes": public_entries(note for note in state["notes"] if host or not note["hidden"]),
    }
    if host:
        result.update(invite=state["invite"], guests=len(state["guests"]))
    else:
        result.update(name=state["guests"][guest], remaining=max(0, config["shots"] - state["shotCounts"].get(guest, 0)))
    return result


class WeddingApp:
    def __init__(self, data_dir, public_origin=None, setup_code=None):
        data_dir = Path(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        self.database = data_dir / "wedding.sqlite3"
        self.public_origin = public_origin
        self.setup_hash = digest(setup_code) if setup_code else None
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA secure_delete=ON")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS wedding (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    state TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS photos (
                    id TEXT PRIMARY KEY, image BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS photo_uploads (
                    guest TEXT NOT NULL, upload_id TEXT NOT NULL, photo_id TEXT NOT NULL,
                    PRIMARY KEY (guest, upload_id)
                );
            """)
            legacy = data_dir / "wedding.json"
            if legacy.is_file():
                self.import_legacy(db, legacy)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.database, timeout=10)
        try:
            db.execute("PRAGMA secure_delete=ON")
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def import_legacy(db, legacy):
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM wedding").fetchone():
            return
        state = json.loads(legacy.read_text(encoding="utf-8"))
        with_photos = state["photos"] + [note for note in state["notes"] if note["hasPhoto"]]
        for entry in with_photos:
            photo_id = entry["id"]
            if not valid_token(photo_id):
                raise ValueError("Invalid photo ID in the previous wedding data.")
            image = (legacy.parent / ("photo%2F" + photo_id)).read_bytes()
            db.execute("INSERT INTO photos VALUES (?, ?)", (photo_id, image))
        db.execute("INSERT INTO wedding VALUES (1, ?)", (json.dumps(state),))

    def __call__(self, environ, start_response):
        try:
            status, content_type, body, headers = self.route(environ)
        except RequestError as error:
            status, content_type, body, headers = response_json({"error": str(error)}, error.status)
        except sqlite3.OperationalError as error:
            logging.exception("Wedding database error")
            busy = getattr(error, "sqlite_errorcode", None) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
            status, content_type, body, headers = response_json(
                {"error": "The roll is busy. Please try again." if busy else "Wedding storage is unavailable."},
                503 if busy else 500,
            )
        except Exception:
            logging.exception("Wedding request failed")
            status, content_type, body, headers = response_json({"error": "Something went wrong. Please try again."}, 500)
        start_response(
            f"{status} {HTTPStatus(status).phrase}",
            PRIVACY_HEADERS + [("Content-Type", content_type), ("Content-Length", str(len(body)))] + list(headers),
        )
        return [b"" if environ["REQUEST_METHOD"] == "HEAD" else body]

    def route(self, environ):
        path = environ["PATH_INFO"]
        method = environ["REQUEST_METHOD"]
        if path in ASSETS and method in ("GET", "HEAD"):
            filename, mime = ASSETS[path]
            return 200, mime, (ROOT / "src" / filename).read_bytes(), ()
        media_request = path.startswith("/media/") and method in ("GET", "HEAD")
        wedding_request = path == "/api/wedding" and method in ("GET", "HEAD")
        if not (media_request or wedding_request or (path.startswith("/api/") and method == "POST")):
            raise RequestError("Page unavailable.", 404)

        host = environ.get("HTTP_HOST", "")
        origin = self.public_origin or f"{environ['wsgi.url_scheme']}://{host}"
        loopback = environ.get("REMOTE_ADDR") in ("127.0.0.1", "::1")
        local = not self.public_origin and loopback and re.fullmatch(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?", host)
        setup_allowed = bool(local or self.setup_hash)
        query = parse_qs(environ.get("QUERY_STRING", ""), keep_blank_values=True, max_num_fields=30)
        is_post = method == "POST"
        if is_post and environ.get("HTTP_ORIGIN") != origin:
            raise RequestError("Open the wedding site to make this change.", 403)

        # Parse submissions before taking SQLite's write lock.
        photo_data = upload(environ) if is_post and path in ("/api/photo", "/api/note") else None
        data = request_json(environ) if is_post and photo_data is None else {}
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE" if is_post else "BEGIN")
            row = db.execute("SELECT state FROM wedding WHERE id = 1").fetchone()
            state = json.loads(row[0]) if row else None
            role, guest = viewer(environ, state) if state else (None, None)
            if wedding_request:
                return response_json(wedding_view(
                    state, role, guest, query.get("invite", [None])[0], setup_allowed, bool(self.setup_hash),
                ))
            if media_request:
                return self.media(db, state, role, guest, path[7:], "download" in query)
            return self.write(db, state, role, guest, path, data, photo_data, origin, setup_allowed)

    @staticmethod
    def media(db, state, role, guest, photo_id, download):
        if state is None or role is None or not valid_token(photo_id):
            raise RequestError("Photo unavailable.", 404)
        album_photo = next((entry for entry in state["photos"] if entry["id"] == photo_id), None)
        note = next((entry for entry in state["notes"] if entry["id"] == photo_id and entry["hasPhoto"]), None)
        permitted = (
            album_photo and photo_visible(state["config"], role, guest, album_photo)
            or note and (role == "host" or not note["hidden"])
        )
        if not permitted:
            raise RequestError("Photo unavailable.", 404)
        image = db.execute("SELECT image FROM photos WHERE id = ?", (photo_id,)).fetchone()
        if image is None:
            raise RequestError("Photo unavailable.", 404)
        headers = [("Content-Disposition", f'attachment; filename="wedding-{photo_id}.jpg"')] if download else ()
        return 200, "image/jpeg", image[0], headers

    def write(self, db, state, role, guest, path, data, photo_data, origin, setup_allowed):
        if path == "/api/setup":
            if not setup_allowed or (self.setup_hash and not hmac.compare_digest(
                digest(clean(data.get("setupCode"), 256)), self.setup_hash
            )):
                raise RequestError("The host setup code is required.", 403)
            if state is not None:
                raise RequestError("This wedding is already set up.", 409)
            recovery = token()
            state = {
                "config": settings(data), "hostHash": digest(recovery), "invite": token(),
                "guests": {}, "shotCounts": {}, "photos": [], "notes": [],
            }
            db.execute("INSERT INTO wedding VALUES (1, ?)", (json.dumps(state),))
            return response_json({"recoveryCode": recovery}, 201, [session("roll_host", recovery, origin)])
        if state is None:
            raise RequestError("The wedding has not been set up yet.", 404)

        result = {}
        headers = []
        status = 200
        if path == "/api/host-login":
            code = data.get("code")
            if not valid_token(code) or not hmac.compare_digest(digest(code), state["hostHash"]):
                raise RequestError("That recovery code does not match.", 403)
            return response_json({}, headers=[session("roll_host", code, origin)])
        if path == "/api/leave-host":
            return response_json({}, headers=[session("roll_host", "", origin, lifetime=0)])
        if path == "/api/join":
            name = clean(data.get("name"), 42)
            if not name:
                raise RequestError("Enter the name you want guests to see.")
            invite = data.get("invite")
            if not valid_token(invite) or not hmac.compare_digest(invite, state["invite"]):
                raise RequestError("This invitation is no longer valid.", 403)
            if guest is None and len(state["guests"]) >= 600:
                raise RequestError("The wedding has reached its guest limit.")
            guest = guest or token()
            state["guests"][guest] = name
            headers.append(session("roll_guest", guest, origin))
        elif path in ("/api/photo", "/api/note"):
            if role != "guest":
                raise RequestError("Join using your guest invitation first.", 403)
            result = {"id": self.contribute(db, state, guest, photo_data, path == "/api/photo")}
            status = 201
        else:
            if role != "host":
                raise RequestError("Only the host can make this change.", 403)
            if path == "/api/settings":
                state["config"] = settings(data)
            elif path == "/api/rotate-invite":
                state["invite"] = token()
            elif path == "/api/moderate":
                self.moderate(db, state, data)
            else:
                raise RequestError("Page unavailable.", 404)
        db.execute("UPDATE wedding SET state = ? WHERE id = 1", (json.dumps(state),))
        return response_json(result, status, headers)

    @staticmethod
    def contribute(db, state, guest, photo_data, is_photo):
        image, message, upload_id = photo_data
        entry = {"id": token(), "by": guest, "name": state["guests"][guest], "time": utc_now()}
        if is_photo:
            if upload_id is not None:
                if not valid_token(upload_id):
                    raise RequestError("Invalid photo upload ID.")
                saved = db.execute(
                    "SELECT photo_id FROM photo_uploads WHERE guest = ? AND upload_id = ?", (guest, upload_id),
                ).fetchone()
                if saved:
                    return saved[0]
            if not image:
                raise RequestError("Choose a photo first.")
            config = state["config"]
            if not roll_open(config):
                raise RequestError("The wedding roll has closed.")
            if len(state["photos"]) >= 2500:
                raise RequestError("The wedding roll is full.")
            used = state["shotCounts"].get(guest, 0)
            if used >= config["shots"]:
                raise RequestError("You have used all your shots.")
            state["shotCounts"][guest] = used + 1
            state["photos"].insert(0, entry)
            if upload_id is not None:
                db.execute("INSERT INTO photo_uploads VALUES (?, ?, ?)", (guest, upload_id, entry["id"]))
        else:
            if not message:
                raise RequestError("Write a message for the couple.")
            notes = state["notes"]
            if len(notes) >= 800 or sum(note["by"] == guest for note in notes) >= 8:
                raise RequestError("The guest book has reached its message limit.")
            entry.update(message=message, hasPhoto=bool(image), hidden=False)
            notes.insert(0, entry)
        if image:
            db.execute("INSERT INTO photos VALUES (?, ?)", (entry["id"], image))
        return entry["id"]

    @staticmethod
    def moderate(db, state, data):
        photo_id, action = data.get("id"), data.get("action")
        note = next((entry for entry in state["notes"] if entry["id"] == photo_id), None)
        photo = next((entry for entry in state["photos"] if entry["id"] == photo_id), None)
        if note is None and photo is None:
            raise RequestError("That contribution is already gone.", 404)
        if action == "delete":
            if note:
                state["notes"].remove(note)
            if photo:
                state["photos"].remove(photo)
            db.execute("DELETE FROM photos WHERE id = ?", (photo_id,))
        elif note and action in ("hide", "show"):
            note["hidden"] = action == "hide"
        else:
            raise RequestError("Unknown moderation action.")


def create_app():
    """WSGI application factory for a production Python server."""
    public_origin = os.environ.get("WEDDING_PUBLIC_ORIGIN") or os.environ.get("RENDER_EXTERNAL_URL") or ""
    return WeddingApp(
        os.environ.get("WEDDING_DATA_DIR") or ROOT / ".local-data",
        public_origin=public_origin.rstrip("/") or None,
        setup_code=os.environ.get("WEDDING_SETUP_CODE"),
    )


def main():
    parser = argparse.ArgumentParser(description="Run Ever After Roll locally.")
    parser.add_argument("--port", type=int, default=4173)
    args = parser.parse_args()
    with make_server("127.0.0.1", args.port, create_app()) as server:
        print(f"Ever After Roll is running at http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
