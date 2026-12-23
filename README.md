# Rocket.Chat Direct-Message Purger

A standalone utility that periodically checks whether both participants in a direct
message (DM) room have read each message, then deletes messages that both have read.
It does not modify Rocket.Chat itself.

## How It Works

| Stage | Method | Reason |
|---|---|---|
| Read detection | Read-only MongoDB access: read each participant's `ls` (last-read timestamp) from `rocketchat_subscription`, and consider a message read by both when `ts <= min(both ls values)` | Rocket.Chat Community Edition's REST API can only inspect the caller's subscription and has no administrative API for another user's read state (`read_receipts` per-message receipts are an Enterprise Edition/license feature). A direct local database connection is the most reliable option in a test environment. |
| Deletion | REST `POST /v1/chat.delete` with administrator credentials and `asUser=true` to delete as the message author | Starting with Rocket.Chat 8.x, `canDeleteMessage` requires the deleting user to have access to the room. An administrator who is not a participant may be rejected when deleting another user's DM. The `asUser` path validates only the caller's `force-delete-message` permission (administrators normally have it). The API broadcasts `notify.deleteMessage`, so messages disappear from the UI in real time for connected participants. Direct database deletion requires the other participant to refresh. |
| Scheduling | Local polling every 30 seconds by default | A message is deleted on the next poll after both participants have read it, which satisfies the five-minute requirement. Failed polls are retried on the next cycle. |

The operation is naturally idempotent: deleted messages disappear from MongoDB query
results and are not processed again. Requests to delete an already nonexistent message
are treated as successful.

## Usage

```bash
cd /path/to/rc-dm-purger
pip3 install -r requirements.txt

# Copy .env.example to .env and fill in the configuration.
# The script automatically loads .env from its own directory.
python3 purger.py          # Continuous polling mode
python3 purger.py --once   # Run once and exit (for cron)
```

### crontab + venv (Ubuntu)

```bash
cd /path/to/rc-dm-purger
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp .env.example .env   # Fill in the configuration
```

Call the virtual-environment Python directly from cron (no `source activate` needed).
The minimum cron interval is one minute, so a message is deleted no later than about
one minute after it has been read, satisfying the five-minute requirement:

```cron
* * * * * cd /path/to/rc-dm-purger && .venv/bin/python3 purger.py --once >> purger.log 2>&1
```

The script automatically reads `.env` from its own directory, so cron does not need
additional environment variables. `RC_POLL_SECONDS` applies only to continuous mode.

### Configuration

Configuration can be provided as environment variables or in `.env`.

| Variable | Description | Default |
|---|---|---|
| `RC_URL` | Rocket.Chat base URL | `http://localhost:3000` |
| `MONGO_URL` / `MONGO_DB` | Read-only MongoDB connection and database name | `mongodb://localhost:27017` / `rocketchat` |
| `RC_ADMIN_USER` / `RC_ADMIN_PASS` | Administrator credentials (required) | — |
| `RC_DM_USERNAMES` | Comma-separated usernames of both DM participants (recommended) | — |
| `RC_ROOM_ID` | Direct room `_id`; choose either this or `RC_DM_USERNAMES` | — |
| `RC_POLL_SECONDS` | Polling interval in seconds | `30` |
| `RC_DELAY_MINUTES` | Delay after both participants read a message before deleting it (`0` deletes immediately; decimals are supported, e.g. `0.5` is 30 seconds) | `0` |
| `RC_BATCH` | Maximum messages to attempt per poll | `200` |
| `RC_LOG_LEVEL` | Log level; `INFO` logs warnings and errors, while `DEBUG` shows detailed activity | `INFO` |

The `RC_DELAY_MINUTES` grace period starts from the LATER participant's read time
(the maximum `ls`): that is when the eligible messages finished being read by both.
Nothing is deleted within N minutes of either participant's most recent read, so
whether one participant keeps reading or comes back later to catch up on a backlog
the other participant read long ago, deletion stays postponed until the room has
been quiet for N minutes.

**Messages that are not deleted:** pinned messages and messages starred by either
participant are excluded directly by the query (`pinned: {$ne: true}` and
`starred.0: {$exists: false}`). Star data is stored in the message document as a
`starred: [{_id: userId, ...}]` array; a star from either participant preserves the message.

To find `MONGO_URL`, inspect the Rocket.Chat service's `MONGO_URL` environment variable
in docker-compose. If the MongoDB container port is mapped to the host, use
`mongodb://127.0.0.1:<port>`. Rocket.Chat MongoDB runs as a replica set and advertises
container hostnames such as `mongodb:27017`. PyMongo performs replica-set discovery,
but the host cannot resolve that name. Therefore, a host connection must add
`?directConnection=true` to skip replica-set discovery.

Rocket.Chat 8.x uses singular collection names (`rocketchat_room`,
`rocketchat_message`, and `rocketchat_subscription`), and the script queries these names.

## Caveats

1. **Deleted-message settings:** Confirm that `Message_KeepHistory` and
   `Message_ShowDeletedStatus` are disabled in the administration panel. Community
   Edition disables them by default. If enabled, deletion leaves a "message deleted"
   placeholder, which does not meet the intended disappearing-message behavior.
2. **Read semantics:** The script uses the room-level `ls`, which updates when the
   other participant opens the room and reaches the latest message. It does not use
   per-message read receipts that prove a particular message was viewed. This matches
   Rocket.Chat's native read-receipt derivation logic. If the other participant never
   opens the room, messages remain, which is the intended behavior.
3. **Permissions:** Deletion depends on the administrator role having
   `force-delete-message`. Do not use an account with reduced permissions.
4. **Room type validation:** Whether `RC_ROOM_ID` or `RC_DM_USERNAMES` is used, the
   script validates at startup that the target room is a DM (`t: 'd'`). A channel or
   group ID is rejected to prevent accidental large-scale deletion.
5. MongoDB access is read-only; the script never writes to the database.
6. **Disable threads (optional):** To avoid deleting thread messages before they are
   opened, go to Administration → Threads and disable Enable (`Threads_enabled`;
   enabled by default) to disable threads for the entire workspace.
