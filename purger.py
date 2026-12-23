#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Rocket.Chat direct-message purger (no source changes).

How it works:
  - Community Edition has no administrative API for another user's read state
    (per-message read_receipts are an Enterprise Edition feature), so the script
    uses a read-only MongoDB connection and compares the DM participants' `ls`
    (last-read timestamps) from rocketchat_subscription with message `ts` values
    from rocketchat_message to determine when both have read a message.
  - Deletion does not write to the database (direct database deletion does not
    notify connected clients). It calls REST POST /v1/chat.delete as an
    administrator with asUser=true to delete as the message author.
    Starting with Rocket.Chat 8.x, canDeleteMessage requires room access, so
    a non-participant administrator may be rejected. The asUser path validates
    only the caller's force-delete-message permission.
    The server broadcasts notify.deleteMessage, removing messages from connected
    clients immediately.

All configuration is provided through environment variables (see README.md).
The polling interval defaults to 30 seconds.
"""

import logging
import os
import sys
import time
from datetime import datetime, timedelta

import requests
from pymongo import MongoClient

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

EXCLUDED_TYPES = {"rm"}  # rm = deleted placeholder; do not process again
LOG_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}


def load_env_file() -> None:
    """Load .env (KEY=VALUE) from the script directory without overriding existing variables."""
    env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.env')
    if not os.path.isfile(env_path):
        return
    with open(env_path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, _, value = line.partition('=')
            key, value = key.strip(), value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                value = value[1:-1]
            os.environ.setdefault(key, value)


def load_config() -> dict:
    log_level = os.getenv("RC_LOG_LEVEL", "INFO").upper()
    if log_level not in LOG_LEVELS:
        raise SystemExit(
            f"Invalid RC_LOG_LEVEL: {log_level}; choose one of: {', '.join(sorted(LOG_LEVELS))}"
        )
    cfg = {
        "rc_url": os.getenv("RC_URL", "http://localhost:3000").rstrip("/"),
        "mongo_url": os.getenv("MONGO_URL", "mongodb://localhost:27017"),
        "mongo_db": os.getenv("MONGO_DB", "rocketchat"),
        "admin_user": os.getenv("RC_ADMIN_USER", ""),
        "admin_pass": os.getenv("RC_ADMIN_PASS", ""),
        "room_id": os.getenv("RC_ROOM_ID", ""),
        # Comma-separated usernames of both DM participants; ignored when RC_ROOM_ID is set
        "usernames": os.getenv("RC_DM_USERNAMES", ""),
        "poll_seconds": float(os.getenv("RC_POLL_SECONDS", "30")),
        # Minutes to wait after both participants read (0 deletes immediately; decimals allowed)
        "delay_minutes": float(os.getenv("RC_DELAY_MINUTES", "0")),
        # Maximum messages to attempt per cycle (avoid deleting too many at once)
        "batch": int(os.getenv("RC_BATCH", "200")),
        "log_level": log_level,
    }
    missing = [k for k in ("admin_user", "admin_pass") if not cfg[k]]
    if missing:
        raise SystemExit(f"Missing required environment variables: {', '.join(missing)}")
    if not cfg["room_id"] and not cfg["usernames"]:
        raise SystemExit("Provide either RC_ROOM_ID or RC_DM_USERNAMES")
    return cfg


# ---------------------------------------------------------------------------
# REST client (deletion only)
# ---------------------------------------------------------------------------

class RcClient:
    def __init__(self, cfg: dict):
        self.base = cfg["rc_url"]
        self.user = cfg["admin_user"]
        self.password = cfg["admin_pass"]
        self.session = requests.Session()
        self.token = None
        self.uid = None
        self._login()

    def _login(self):
        resp = self.session.post(
            f"{self.base}/api/v1/login",
            json={"user": self.user, "password": self.password},
            timeout=10,
        )
        resp.raise_for_status()
        data = resp.json()
        if data.get("status") != "success":
            raise RuntimeError(f"Rocket.Chat login failed: {data}")
        self.token = data["data"]["authToken"]
        self.uid = data["data"]["userId"]
        logging.debug("Logged in to Rocket.Chat as administrator %s", self.user)

    def _headers(self) -> dict:
        return {"X-Auth-Token": self.token, "X-User-Id": self.uid}

    def delete_message(self, room_id: str, msg_id: str, _retried: bool = False) -> bool:
        """Delete one message. Return True when it no longer exists."""
        # asUser=true deletes as the message author. Starting with Rocket.Chat 8.x,
        # canDeleteMessage requires room access, so a non-participant administrator
        # deleting another user's DM may be rejected (error-action-not-allowed).
        # The asUser path validates only the caller's force-delete-message permission.
        resp = self.session.post(
            f"{self.base}/api/v1/chat.delete",
            headers=self._headers(),
            json={"roomId": room_id, "msgId": msg_id, "asUser": True},
            timeout=10,
        )
        if resp.status_code == 401 and not _retried:  # token expired; log in once and retry
            self._login()
            return self.delete_message(room_id, msg_id, _retried=True)
        body = resp.json() if resp.content else {}
        if resp.status_code == 200 and body.get("success"):
            return True
        # A previously deleted message returns an error; treat it as success (idempotent)
        if "not found" in str(body.get("error", "")).lower():
            logging.debug("Message %s no longer exists; skipping", msg_id)
            return True
        logging.error("Failed to delete message %s: HTTP %s %s", msg_id, resp.status_code, body)
        return False


# ---------------------------------------------------------------------------
# MongoDB (read-only, used only for read-state detection)
# Rocket.Chat 8.x uses singular collection names (rocketchat_room,
# rocketchat_message, and rocketchat_subscription), unlike older Meteor-era names.
# ---------------------------------------------------------------------------

def resolve_room_id(db, usernames_csv: str) -> str:
    names = [n.strip() for n in usernames_csv.split(",") if n.strip()]
    if len(names) != 2:
        raise SystemExit(f"RC_DM_USERNAMES requires exactly two usernames; received: {names}")
    room = db.rocketchat_room.find_one({"t": "d", "usernames": {"$all": names}}, {"_id": 1})
    if not room:
        raise SystemExit(f"No DM room found for users {names}; check the usernames")
    logging.debug("Resolved DM room: %s -> %s", names, room["_id"])
    return room["_id"]


def validate_room_is_dm(db, room_id: str) -> None:
    """Validate that the target room is a DM to prevent accidental deletion."""
    room = db.rocketchat_room.find_one({"_id": room_id}, {"t": 1, "usernames": 1})
    if not room:
        raise SystemExit(f"Room {room_id} does not exist; check RC_ROOM_ID")
    if room.get("t") != "d":
        raise SystemExit(
            f"Room {room_id} is not a DM (type is {room.get('t')}); refusing to run"
        )
    logging.debug("Room validation passed: DM %s", room.get("usernames"))


def get_read_state(db, room_id: str):
    """Return (both_read_ts, last_read_ts) for the DM participants.

    both_read_ts = min(ls): messages with ts <= both_read_ts have been read by
    both participants. last_read_ts = max(ls): when the later participant last
    read, which bounds the time the eligible messages finished being read by
    both. Returns (None, None) when the read state cannot be determined.
    """
    subs = list(db.rocketchat_subscription.find({"rid": room_id}, {"u._id": 1, "ls": 1}))
    if len(subs) < 2:
        logging.warning("Room %s has fewer than two subscriptions (%d); skipping cycle", room_id, len(subs))
        return None, None
    ls_values = [s["ls"] for s in subs if s.get("ls")]
    if len(ls_values) < 2:
        logging.debug("A participant has never opened the room; deleting no messages")
        return None, None
    return min(ls_values), max(ls_values)


def get_due_message_ids(db, room_id: str, both_read_ts, batch: int) -> list:
    """Return IDs of messages read by both participants, oldest first.

    PyMongo returns naive UTC datetime values, so ts and ls can be compared directly.
    """
    messages = db.rocketchat_message.find(
        {
            "rid": room_id,
            "t": {"$nin": list(EXCLUDED_TYPES)},
            "_hidden": {"$ne": True},
            # Do not delete pinned messages or messages starred by either participant
            "pinned": {"$ne": True},
            "starred.0": {"$exists": False},
        },
        {"ts": 1},
    ).sort("ts", 1).limit(batch)
    return [m["_id"] for m in messages if m["ts"] <= both_read_ts]


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------

def run_cycle(db, client: RcClient, room_id: str, cfg: dict):
    both_read_ts, last_read_ts = get_read_state(db, room_id)
    if both_read_ts is None:
        return

    # Grace period: wait N minutes after both participants finished reading.
    # The later participant's read position (max ls) bounds when the eligible
    # messages finished being read by both, so the timer must start there;
    # starting from min ls would let the delay elapse while the later
    # participant is only just now reading the backlog. If either participant
    # keeps reading, max ls advances and deletion stays postponed until the
    # room has been quiet for N minutes.
    if cfg["delay_minutes"] > 0:
        eligible_at = last_read_ts + timedelta(minutes=cfg["delay_minutes"])
        now = datetime.utcnow()
        if now < eligible_at:
            logging.debug(
                "Last participant read through %s; RC_DELAY_MINUTES=%s requires waiting until %s (%d seconds remaining)",
                last_read_ts, cfg["delay_minutes"], eligible_at, (eligible_at - now).total_seconds(),
            )
            return

    due_ids = get_due_message_ids(db, room_id, both_read_ts, cfg["batch"])
    if not due_ids:
        return
    logging.debug("Both participants read through %s; %d messages are due", both_read_ts, len(due_ids))
    deleted = 0
    for msg_id in due_ids:
        try:
            if client.delete_message(room_id, msg_id):
                deleted += 1
        except requests.RequestException as exc:
            logging.error("Network error deleting %s; retrying next cycle: %s", msg_id, exc)
    logging.debug("Cycle deletion complete: %d/%d", deleted, len(due_ids))


def main():
    load_env_file()
    cfg = load_config()
    logging.basicConfig(
        level=cfg["log_level"],
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    mongo = MongoClient(cfg["mongo_url"], tz_aware=False)
    db = mongo[cfg["mongo_db"]]
    room_id = cfg["room_id"] or resolve_room_id(db, cfg["usernames"])
    validate_room_is_dm(db, room_id)
    client = RcClient(cfg)

    if "--once" in sys.argv:  # One-shot mode for cron
        try:
            run_cycle(db, client, room_id, cfg)
        except Exception:
            logging.exception("Cycle processing failed")
            sys.exit(1)
        return

    logging.debug(
        "Polling room %s every %s seconds (Ctrl+C to exit)",
        room_id, cfg["poll_seconds"],
    )
    try:
        while True:
            try:
                run_cycle(db, client, room_id, cfg)
            except requests.RequestException as exc:
                logging.error("Network error; skipping cycle: %s", exc)
            except Exception:
                logging.exception("Cycle processing failed; retrying next cycle")
            time.sleep(cfg["poll_seconds"])
    except KeyboardInterrupt:
        logging.debug("Exited")


if __name__ == "__main__":
    sys.exit(main())
