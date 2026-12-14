"""Agentic Coding Wrapped. Local readers from the standalone report generator."""
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta
from pathlib import Path
import hashlib
import json
import re
import sys
import sqlite3
from contextlib import closing


def varint(buf, pos):
    value = 0
    for shift in range(0, 70, 7):
        byte = buf[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
    raise ValueError("invalid protobuf varint")


def fields(buf):
    result = {}
    pos = 0
    while pos < len(buf):
        tag, pos = varint(buf, pos)
        kind = tag & 7
        if kind == 0:
            value, pos = varint(buf, pos)
        else:
            if kind == 2:
                size, pos = varint(buf, pos)
            elif kind in (1, 5):
                size = 8 if kind == 1 else 4
            else:
                raise ValueError("unsupported protobuf field")
            if pos + size > len(buf):
                raise ValueError("truncated protobuf field")
            value = memoryview(buf)[pos:pos + size]
            pos += size
        result[tag >> 3] = value
    return result


def scan(root, report, records):
    since = report.start.timestamp()
    until = report.end.timestamp()
    for event in records(root / "history.jsonl", warnings=report.warnings):
        stamp = event.get("timestamp")
        if isinstance(stamp, (float, int)) and event.get("display") and not event.get("type"):
            report.message("Antigravity", datetime.fromtimestamp(stamp / 1000), event["display"], event.get("conversationId"))
    seen = set()
    for path in (root / "conversations").glob("*.db"):
        try:
            if path.stat().st_mtime < since and not path.with_suffix(".db-wal").exists():
                continue
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                events = []
                registered = False
                for (blob,) in db.execute("SELECT metadata FROM steps WHERE metadata IS NOT NULL"):
                    step = fields(blob)
                    sec = fields(step.get(1, b"")).get(1, 0)
                    if not sec or not since <= sec <= until:
                        continue
                    if not registered:
                        report.transcript("Antigravity", path)
                        registered = True
                    if 9 not in step:
                        continue
                    usage = fields(step[9])
                    counts = [usage.get(k, 0) for k in (2, 3, 5, 4)]
                    if not any(counts):
                        continue
                    key = bytes(usage.get(11) or usage.get(7) or b"")
                    model = usage.get(1, step.get(11, 0))
                    if key and (model, key) in seen:
                        continue
                    if key:
                        seen.add((model, key))
                    events.append((model, key, counts))
                if not events:
                    continue
                # The same enum can identify different serving models. Match each response to its own label.
                labels = {}
                candidates = {}
                for (blob,) in db.execute("SELECT data FROM gen_metadata"):
                    chat = fields(fields(blob).get(1, b""))
                    usage = fields(chat.get(4, b""))
                    model = usage.get(1, chat.get(3))
                    label = bytes(chat.get(19) or chat.get(21) or b"").decode("utf8", "replace")
                    if label:
                        candidates.setdefault(model, set()).add(label)
                        for field in (7, 11, 12):
                            if field in usage:
                                labels[(model, bytes(usage[field]))] = label
                for model, key, counts in events:
                    options = candidates.get(model, set())
                    fallback = next(iter(options)) if len(options) == 1 else f"Antigravity model {model}"
                    label = labels.get((model, key), fallback)
                    report.usage("Antigravity", label, counts)
                    report.note_model("Antigravity", path.stem, label)
        except (OSError, sqlite3.Error, IndexError, ValueError):
            report.warnings["Unreadable or partially read Antigravity databases"] += 1


class Report:
    def __init__(self, start, end):
        self.start, self.end = start, end
        self.models = defaultdict(lambda: [0]*4)
        self.hours = defaultdict(lambda: [0]*24)
        self.warnings = Counter()
        self.lifetime = Counter()
        self.chat_sizes = {}
        self.chat_models = defaultdict(Counter)
        self.longest = None
        self.largest_file = None
        self.one_hour_writes = Counter()
        self.replayed_tokens = 0

    def note_model(self, agent, chat, model):
        if isinstance(model, str) and model and model not in ("<synthetic>", "unknown"):
            self.chat_models[agent, chat][model] += 1

    def message(self, agent, stamp, text="", chat=None):
        if stamp > self.end or stamp < self.start:
            return
        self.lifetime[stamp.strftime("%Y-%m-%d %H")] += 1
        if text:
            size = len(text.encode("utf-8", errors="replace"))
            if self.longest is None or len(text) > self.longest["chars"]:
                self.longest = dict(agent=agent, chars=len(text), words=len(text.split()))
            if chat:
                item = self.chat_sizes.setdefault((agent, chat), dict(agent=agent, size=0, messages=0))
                item["size"] += size
                item["messages"] += 1
        self.hours[agent][stamp.hour] += 1

    def transcript(self, agent, path):
        try:
            size = path.stat().st_size
        except OSError:
            self.warnings["Unavailable transcript"] += 1
            return
        if self.largest_file is None or size > self.largest_file["bytes"]:
            self.largest_file = dict(agent=agent, bytes=size, format=path.suffix[1:].upper())

    def usage(self, agent, model, counts):
        if not any(counts):
            return
        row = self.models[agent, model or "Unknown model"]
        for i, count in enumerate(counts):
            row[i] += count or 0


def records(path, prefix_filter=None, warnings=None):
    try:
        with path.open("rb") as file:
            for line in file:
                if prefix_filter and not prefix_filter(line):
                    continue
                try:
                    item = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(item, dict):
                    yield item
    except FileNotFoundError:
        return
    except OSError:
        if warnings is not None:
            warnings["Unreadable transcript"] += 1


def local_time(value):
    try:
        return datetime.fromtimestamp(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())
    except (ValueError, TypeError, AttributeError):
        return None


def claude(root, r):
    replies = {}
    prompts = set()
    for path in root.glob("**/*.jsonl"):
        eligible = "subagents" not in path.parts
        for e in records(path, warnings=r.warnings):
            stamp = local_time(e.get("timestamp"))
            if not stamp or not r.start <= stamp <= r.end:
                continue
            if eligible and stamp >= r.start:
                r.transcript("Claude Code", path)
                eligible = False
            m = e.get("message") or {}
            if not isinstance(m, dict):
                continue
            if (e.get("type") == "assistant" and "subagents" not in path.parts
                    and not e.get("isSidechain") and (m.get("model"), m.get("id")) not in replies):
                r.note_model("Claude Code", e.get("sessionId") or path.stem, m.get("model"))
            if e.get("type") == "assistant" and m.get("usage") and m.get("id"):
                u = m["usage"]
                key = m.get("model"), m["id"]
                counts = [u.get(k, 0) or 0 for k in ("input_tokens","output_tokens","cache_read_input_tokens","cache_creation_input_tokens")]
                counts.append((u.get("cache_creation") or {}).get("ephemeral_1h_input_tokens", 0) or 0)
                replies[key] = list(map(max, replies.get(key, [0]*5), counts))
            elif e.get("type") == "user" and not e.get("isMeta") and not e.get("isSidechain") and "subagents" not in path.parts:
                content = m.get("content")
                if e.get("isCompactSummary") or e.get("isVisibleInTranscriptOnly") or e.get("toolUseResult"):
                    continue
                origin = (e.get("origin") or {}).get("kind")
                if origin != "human" and (origin or not isinstance(content, str)):
                    continue
                key = e.get("uuid") or (path, e.get("timestamp"))
                if key not in prompts:
                    prompts.add(key)
                    text = content if isinstance(content, str) else "\n".join(
                        part.get("text", "") for part in (content or []) if isinstance(part, dict) and part.get("type") == "text")
                    if not text.strip() or text.lstrip().startswith(("[Request interrupted", "<local-command-", "<task-notification>", "This session is being continued from a previous conversation")):
                        continue
                    r.message("Claude Code", stamp, text, e.get("sessionId") or path.stem)
    for (model, _), counts in replies.items():
        r.usage("Claude Code", model, counts[:4])
        r.one_hour_writes["Claude Code", model] += min(counts[3], counts[4])

def codex(root, r):
    seen, prompts = {}, set()
    paths = [path for folder in ("sessions", "archived_sessions") for path in (root / folder).rglob("rollout-*.jsonl")]
    for path in sorted(paths, key=lambda path: path.name):
        thread, turn = path.stem, None
        registered = False
        model, previous, human = None, None, None
        for e in records(path, lambda line: any(k in line[:255] for k in (b'session_meta', b'turn_context', b'token_count', b'user_message', b'thread_settings_applied', b'task_started')), warnings=r.warnings):
            p = e.get("payload") or {}
            if e.get("type") == "session_meta" and human is None:
                thread = p.get("id") or thread
                human = p.get("thread_source") in (None, "user", "realtime_voice") and not isinstance(p.get("source"), dict)
            if e.get("type") == "turn_context" or p.get("type") == "task_started":
                turn = p.get("turn_id") or turn
            if e.get("type") == "turn_context" or p.get("type") == "thread_settings_applied":
                model = p.get("model") or (p.get("thread_settings") or {}).get("model") or model
            stamp = local_time(e.get("timestamp"))
            if not stamp:
                continue
            in_window = r.start <= stamp <= r.end
            if in_window and human and e.get("type") == "turn_context":
                r.note_model("Codex", thread, model)
            if e.get("type") != "event_msg":
                continue
            if human and in_window and not registered:
                r.transcript("Codex", path)
                registered = True
            if in_window and p.get("type") == "user_message" and human is True:
                msg = (p.get("message") or "").strip()
                key = (stamp, hashlib.sha256(msg.encode("utf-8", errors="replace")).digest())
                if "## My request for Codex:" in msg:
                    msg = msg.rsplit("## My request for Codex:", 1)[1].strip()
                machine = re.match(r"^<[A-Za-z_][\w.-]*(?:\s[^>]*)?>|^#\s*(?:AGENTS\.md instructions|Chrome tabs:|Context from my IDE setup:|Files mentioned by the user:|Response annotations:|In app browser:|Selected text:|Selection \d)", msg)
                if msg and not machine and "<INSTRUCTIONS>" not in msg and key not in prompts:
                    prompts.add(key)
                    r.message("Codex", stamp, msg, thread)
                    if ("Codex", thread) not in r.chat_models:
                        r.note_model("Codex", thread, model)
            if p.get("type") != "token_count":
                continue
            info = p.get("info") or {}
            total = info.get("total_token_usage")
            u = info.get("last_token_usage")
            if not u:
                continue
            snapshot = tuple(sorted(total.items())) if total else None
            if snapshot is not None and previous == snapshot:
                continue
            previous = snapshot
            # Copied parent turns keep the turn ID and counters, even when the rollout rewrites timestamps.
            identity = (turn or thread, snapshot, tuple(sorted(u.items()))) if snapshot else (thread, stamp, tuple(sorted(u.items())))
            if identity in seen:
                if in_window and seen[identity] != thread:
                    r.replayed_tokens += u.get("input_tokens",0) + u.get("output_tokens",0)
                continue
            seen[identity] = thread
            if not in_window:
                continue
            cached = u.get("cached_input_tokens", 0)
            writes = u.get("cache_write_input_tokens", 0)
            r.usage("Codex", model, [max(0,u.get("input_tokens",0)-cached-writes),u.get("output_tokens",0),cached,writes])


def rate_for(name, rates):
    key = name.lower()
    base = re.sub(r"-tiered-(xhigh|high|medium|low|minimal)$", "", key)
    return rates.get(name, rates.get(key, rates.get(base)))


def model_price(report, agent, model, counts, rates):
    rate = rate_for(model, rates)
    if not rate:
        return None
    charge = sum(n*p for n,p in zip(counts,rate))
    # Claude one-hour cache writes use 2x input; other writes already have their short-duration rate.
    charge += report.one_hour_writes[agent, model] * (2 * rate[0] - rate[3])
    return charge / 1e6
