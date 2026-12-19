# Rocket.Chat Direct-Message Purger

A standalone utility that periodically checks whether both participants in a direct
message (DM) room have read each message, then deletes messages that both have read.
It does not modify Rocket.Chat itself. An optional client-side custom script (also
zero source changes) covers clients that miss deletion events while backgrounded or
disconnected; see the [companion script](#companion-client-side-reconcile-script-optional) below.

## How It Works

| Stage | Method | Reason |
|---|---|---|
| Read detection | Read-only MongoDB access: read each participant's `ls` (last-read timestamp) from `rocketchat_subscription`, and consider a message read by both when `ts <= min(both ls values)` | Rocket.Chat Community Edition's REST API can only inspect the caller's subscription and has no administrative API for another user's read state (`read_receipts` per-message receipts are an Enterprise Edition/license feature). A direct local database connection is the most reliable option in a test environment. |
| Deletion | REST `POST /v1/chat.delete` with administrator credentials and `asUser=true` to delete as the message author | Starting with Rocket.Chat 8.x, `canDeleteMessage` requires the deleting user to have access to the room. An administrator who is not a participant may be rejected when deleting another user's DM. The `asUser` path validates only the caller's `force-delete-message` permission (administrators normally have it). The API broadcasts `notify.deleteMessage`, so messages disappear from the UI in real time for connected participants; a client that is backgrounded or disconnected at that moment misses the event (see the [companion client script](#companion-client-side-reconcile-script-optional)). Direct database deletion requires the other participant to refresh. |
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

The `RC_DELAY_MINUTES` grace period starts from the slower participant's read time
(the minimum `ls`). If both participants continue reading, the read position keeps
advancing and deletion keeps being postponed until the conversation remains inactive
for N minutes. This is usually the intended behavior: clear the room only after N
minutes of inactivity.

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

## Companion: client-side reconcile script (optional)

The `notify.deleteMessage` event broadcast by `chat.delete` is fire-and-forget: it is
neither persisted nor replayed. A client that is in the background (desktop window
minimized or unfocused, mobile browser backgrounded) and happens to be disconnected at
that moment misses the event. After reconnecting, Rocket.Chat only backfills new
messages (`loadMissedMessages`) and does not replay deletions, so the deleted message
stays on screen until a full page reload.

[`custom-script.js`](custom-script.js) closes this gap through Rocket.Chat's built-in
Custom Script mechanism (again with zero source changes): when the user returns to the
foreground, it compares the messages rendered in the current `/direct/` room with the
latest messages on the server, and removes any message that exists locally but not on
the server by reusing the client's own deletion handling.

| Item | Details |
|---|---|
| Install | Administration → Settings → Layout → Custom Scripts → **Custom Script for Logged In Users**. Paste the entire contents of `custom-script.js` and save. Clients must do a **full page reload** once for it to take effect (the script is injected at page load). If the setting already contains other scripts, append the IIFE at the end of the file after them (the server wraps them all in a single handler) |
| Trigger | `visibilitychange` / window `focus`; a check runs only after being away (hidden or unfocused) for ≥30s, with ≥30s between checks. If the connection has not been restored yet on return, it waits for reconnection (up to 60s) |
| Scope | Only rooms whose URL is `/direct/…`; the latest ≤200 regular messages (system messages and pending outgoing messages are ignored) |
| Requirement | `Message_ShowDeletedStatus` disabled (same as Caveat 1). When enabled, deletion becomes a message update event, which the script does not handle |
| Debugging | Set `DEBUG` to `true` at the top of the file; after returning to the foreground, a one-line reconcile result is shown in the bottom-left corner of the page (no devtools needed on a phone) |

Verified on Rocket.Chat 8.5.5 with desktop Chrome and Android Chrome 159 (legacy DDP
transport, i.e. `SDK_DDP_Transport_Enabled` off). The script relies on client internals
(frame dispatch on `Meteor.connection._stream`, the `data-mid`/`data-own` attributes on
message DOM nodes) and may break after an upgrade; if it does, it simply does nothing.
It cannot delete anything on the server: the injected event is local-only and is never
sent to the server.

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
