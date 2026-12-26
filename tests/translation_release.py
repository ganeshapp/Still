#!/usr/bin/env python3
"""Exercise the packaged Still reader offline. Requires a macOS GUI session.

Run the native github_packs_and_real_offline_inference test with
STILL_KEEP_TEST_PACKS=1 first, then run python3 tests/translation_release.py.
The input library is the three-post Ruanyifeng smoke fixture.
"""

import argparse
from contextlib import closing
import hashlib
import html
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "artifacts"
FEED = ARTIFACTS / "translation-feed"
PACKS = ARTIFACTS / "translation-packs-live" / "Translation Models"
CATALOG = ROOT / "src-tauri/src/translation/packs.json"
CJK = re.compile(r"[\u3400-\u9fff\uac00-\ud7a3]")


def check_idle(binary):
    # A separately installed release may be running with the user's library.
    # Leave it alone. Never exercise that same executable while it is in use.
    running = subprocess.check_output(["/bin/ps", "-Ao", "comm="], text=True)
    if str(binary) in (line.strip() for line in running.splitlines()):
        raise RuntimeError("The requested Still binary is already open.")


def prepare(directory):
    library = directory / "library.sqlite"
    original = FEED / library.name
    if not (FEED / ".still-smoke-fixture").is_file() or original.is_symlink():
        raise RuntimeError("Expected the isolated Ruanyifeng smoke fixture.")
    with closing(sqlite3.connect(original.as_uri() + "?mode=ro", uri=True)) as src:
        with closing(sqlite3.connect(library)) as db:
            src.backup(db)  # Includes committed WAL frames.
    dest = directory / PACKS.name
    for pack in json.loads(CATALOG.read_text()):
        name = Path(pack["archive"]).stem
        for member in pack["files"]:
            file = PACKS / name / member["path"]
            if not file.is_file() or file.stat().st_size != member["bytes"]:
                raise RuntimeError(f"Missing or incomplete test model file {file}")
        shutil.copytree(PACKS / name, dest / name)
    return library


def seed(db, source):
    if source == "zh-Hans":
        feed = 1
        row = db.execute(
            "SELECT a.id FROM articles a JOIN feeds f ON a.feed_id=f.id "
            "WHERE f.id=1 AND f.url LIKE 'https://www.ruanyifeng.com/%' "
            "ORDER BY a.published_at DESC, a.id DESC LIMIT 1"
        ).fetchone()
        if not row:
            raise RuntimeError("Expected a Ruanyifeng post in feed 1.")
        article = row[0]
    else:
        feed = db.execute(
            "INSERT INTO feeds (url,title) VALUES ('https://example.invalid/feed','서울')"
        ).lastrowid
        article = db.execute(
            "INSERT INTO articles (feed_id,guid,title,published_at,received_at,content,summary) "
            "VALUES (?, 'ko-test', '오늘의 날씨', datetime('now'), datetime('now'), "
            "'<p>오늘은 한강을 따라 산책합니다.</p><p>오늘 날씨가 좋습니다.</p>', '서울에서 보낸 하루')",
            (feed,),
        ).lastrowid
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='article_translations'").fetchone():
        db.execute("DELETE FROM article_translations")
    session = {"scope": {"kind": "feed", "id": feed}, "selectedId": article}
    db.executemany(
        "INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)",
        [("ui.refresh_minutes", "0"), ("ui.session", json.dumps(session)),
         (f"translation.feed.{feed}", "always"), ("translation.mode", "translated")],
    )
    db.commit()
    return article


class ReaderText(HTMLParser):
    """Independently enumerate source text in the two simple smoke fixtures."""

    def __init__(self):
        super().__init__()
        self.texts = []
        self.protected = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"code", "pre", "math", "style", "script", "svg"}:
            self.protected += 1

    def handle_endtag(self, tag):
        if tag in {"code", "pre", "math", "style", "script", "svg"}:
            self.protected = max(0, self.protected - 1)

    def handle_data(self, text):
        if not self.protected and CJK.search(text):
            self.texts.append(text.strip())


def passages(db, article):
    title, content = db.execute(
        "SELECT title, coalesce(full_content,content) FROM articles WHERE id=?", (article,)
    ).fetchone()
    if re.search(r'<img\b[^>]*\bsrc=["\'](?!data:)', content, re.I):
        raise RuntimeError("The selected fixture must already have its images cached.")
    # Plain paragraphs are exact reader text nodes. They distinguish the opened
    # article from title and summary prefetch, independent of inline segmentation.
    plain = [html.unescape(s).strip() for s in re.findall(r"<p>([^<>]+)</p>", content)]
    body = list(dict.fromkeys(s for s in plain if len(CJK.findall(s)) >= 6))
    if len(body) < 2:
        raise RuntimeError("Insufficient source paragraphs in test article.")
    # Include short fragments, inline links and footer text in the coverage
    # check. Evaluate English word quality only on full plain paragraphs.
    reader = ReaderText()
    reader.feed(content)
    reader.close()
    return list(dict.fromkeys([title, *body, *reader.texts])), len(body)


def digest(source, text):
    key = hashlib.sha256(b"still.argos.zh1.9-ko1.1.v1")
    for value in (source, "en", text):
        encoded = value.encode()
        key.update(len(encoded).to_bytes(8, "big"))
        key.update(encoded)
    return key.digest()


def english(original, result):
    words = lambda s: set(re.findall("[a-z]{2,}", s.lower()))
    return bool(words(result) - words(original)) and not CJK.search(result)


def run(binary, library, source, timeout):
    with closing(sqlite3.connect(library)) as db:
        article = seed(db, source)
        texts, plain_count = passages(db, article)
    keys = [digest(source, s) for s in texts]
    env = dict(os.environ, STILL_DATA_DIR=str(library.parent),
               HOME=str(library.parent), CFFIXED_USER_HOME=str(library.parent))
    check_idle(binary)
    start = time.monotonic()
    first = None
    proc = subprocess.Popen([str(binary)], env=env, cwd=library.parent)
    try:
        with closing(sqlite3.connect(library.as_uri() + "?mode=ro", uri=True)) as db:
            while True:
                if proc.poll() is not None:
                    raise RuntimeError(f"Still exited early with status {proc.returncode}")
                rows = {}
                if db.execute("SELECT 1 FROM sqlite_master WHERE name='article_translations'").fetchone():
                    rows = dict(db.execute(
                        "SELECT digest,translated FROM article_translations WHERE article_id=?",
                        (article,),
                    ))
                elapsed = time.monotonic() - start
                if first is None and keys[1] in rows:
                    first = elapsed
                covered = sum(k in rows for k in keys[1:])
                if keys[0] in rows and covered == len(keys) - 1:
                    break
                if elapsed > timeout:
                    raise RuntimeError(
                        f"{source} timed out after {elapsed:.1f}s, title={keys[0] in rows}, "
                        f"body fragments={covered}/{len(keys)-1}, cached entries={len(rows)}"
                    )
                time.sleep(0.25)
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    with closing(sqlite3.connect(library)) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or db.execute(
            "PRAGMA foreign_key_check"
        ).fetchone() or passages(db, article) != (texts, plain_count):
            raise RuntimeError("Source article or SQLite integrity check failed.")
    outputs = [rows[k] for k in keys]
    changed = sum(english(texts[i], outputs[i]) for i in range(1, plain_count + 1))
    if not english(texts[0], outputs[0]) or not english(texts[1], outputs[1]) or changed < plain_count * 0.75:
        raise RuntimeError(f"{source} expected English title and body, got {outputs[:2]!r}")
    print(f"{source} → en | first paragraph {first:.2f}s | {covered+1}/{len(keys)} fragments "
          f"cached in {elapsed:.2f}s | {plain_count} plain paragraphs | integrity OK", flush=True)
    print(f"  {outputs[0][:100]}\n  {outputs[1][:150]}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, default=ROOT / "release/Still.app")
    parser.add_argument("--timeout", type=int, default=180, help="seconds per language")
    args = parser.parse_args()
    binary = args.app.resolve() / "Contents/MacOS/still"
    check_idle(binary)
    with tempfile.TemporaryDirectory(prefix="still-translation-release-") as folder:
        library = prepare(Path(folder))
        for source in ("zh-Hans", "ko"):
            run(binary, library, source, args.timeout)


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error, RuntimeError) as error:
        sys.exit(f"Translation release test failed: {error}")
