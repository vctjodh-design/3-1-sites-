#!/usr/bin/env python3
"""Fetch protected source endpoints with a real browser TLS fingerprint.

StatsHub, Soccerway/Flashscore and BetExplorer sit behind bot checks that reject
plain HTTP clients (including Node's fetch). curl_cffi reproduces a browser's
TLS/HTTP2 fingerprint, which they accept, so this bridge does the transport for
the Node app.

Blocking resistance:
  - rotated browser fingerprints (Chrome/Safari/Edge) per attempt;
  - optional proxy rotation (payload.proxies or PROXY_URLS), one proxy per URL;
  - per-URL jitter so parallel requests never form a synchronised burst;
  - automatic retries with a new fingerprint + proxy after 403/429/503.

Usage: echo '{"urls": [...], "proxies": ["http://user:pass@host:port"]}' \\
       | python3 statshub_fetch.py
"""

import base64
import json
import os
import random
import sys
import time
from concurrent.futures import ThreadPoolExecutor

PROFILES = ("chrome", "chrome131", "chrome124", "chrome120", "safari17_0")
# Hosts that score each request separately: reuse one browser session instead of
# hammering them in parallel with rotating fingerprints (that reads as a bot).
PERSISTENT_HOSTS = {"api.statshub.com"}
BLOCK_STATUS = {403, 418, 429, 503, 520, 521, 522, 523, 524, 1015, 1020}
DEFAULT_HEADERS = {
    "Accept-Language": "en-GB,en;q=0.9",
    "Cache-Control": "no-cache",
    "Pragma": "no-cache",
}


def _session(profile, proxy):
    from curl_cffi import requests

    for candidate in (profile, "chrome"):
        try:
            return requests.Session(impersonate=candidate, proxy=proxy or None)
        except Exception:  # noqa: BLE001 - older builds know fewer profiles
            continue
    return requests.Session()


def _once(url, timeout, binary, headers, proxy, profile):
    with _session(profile, proxy) as session:
        response = session.get(url, timeout=timeout, headers=headers)
        if binary:
            return {
                "url": url,
                "status": response.status_code,
                "contentType": response.headers.get("content-type", ""),
                "base64": base64.b64encode(response.content).decode("ascii"),
            }
        return {"url": url, "status": response.status_code, "body": response.text}


def _fetch(url, timeout, binary, headers, proxies, index, attempts=3):
    last = None
    for attempt in range(attempts):
        if attempt:
            time.sleep(0.7 + random.random() * 1.6)
        proxy = proxies[(index + attempt) % len(proxies)] if proxies else None
        profile = PROFILES[(index + attempt) % len(PROFILES)]
        try:
            last = _once(url, timeout, binary, headers, proxy, profile)
        except Exception as error:  # noqa: BLE001 - reported back to Node as data
            last = {"url": url, "error": f"{type(error).__name__}: {error}"}
            continue
        if last.get("status") not in BLOCK_STATUS:
            return last
    if attempts > 1:
        time.sleep(0.3 + random.random() * 0.9)
    return last


def _serial(pairs, timeout, binary, headers, proxies):
    """Sequential, one session, one fingerprint: the shape of a real visitor."""
    from curl_cffi import requests

    results = []
    session = None
    profile = "chrome"
    try:
        session = requests.Session(impersonate=profile, proxy=proxies[0] if proxies else None)
    except Exception:  # noqa: BLE001 - older builds know fewer profiles
        session = requests.Session()

    for index, url in pairs:
        last = None
        for attempt in range(3):
            if attempt:
                time.sleep(0.5 + random.random() * 1.0)
                profile = PROFILES[(index + attempt) % len(PROFILES)]
                try:
                    session.close()
                    session = requests.Session(
                        impersonate=profile, proxy=proxies[0] if proxies else None
                    )
                except Exception:  # noqa: BLE001
                    session = requests.Session()
            try:
                response = session.get(url, timeout=timeout, headers=headers)
            except Exception as error:  # noqa: BLE001
                last = {"url": url, "error": f"{type(error).__name__}: {error}"}
                continue
            if binary:
                body = {
                    "url": url,
                    "status": response.status_code,
                    "contentType": response.headers.get("content-type", ""),
                    "base64": base64.b64encode(response.content).decode("ascii"),
                }
            else:
                body = {"url": url, "status": response.status_code, "body": response.text}
            last = body
            if response.status_code not in BLOCK_STATUS:
                break
        results.append(last)
        time.sleep(0.15 + random.random() * 0.2)
    session.close()
    return results


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception as error:  # noqa: BLE001
        json.dump({"error": f"Invalid request payload: {error}"}, sys.stdout)
        return 2

    urls = [str(url) for url in (payload.get("urls") or []) if str(url).startswith("https://")]
    timeout = float(payload.get("timeout") or 30)
    binary = bool(payload.get("binary"))
    attempts = max(1, min(3, int(payload.get("attempts") or 3)))
    headers = payload.get("headers") or {}
    if not isinstance(headers, dict):
        headers = {}
    headers = {**DEFAULT_HEADERS, **headers}

    proxies = [str(proxy) for proxy in (payload.get("proxies") or []) if str(proxy).startswith("http")]
    if not proxies:
        proxies = [
            part.strip()
            for part in str(os.environ.get("PROXY_URLS") or "").split(",")
            if part.strip().startswith("http")
        ]

    if not urls:
        json.dump({"results": []}, sys.stdout)
        return 0

    keyed = {}
    parallel_pairs = []
    serial_pairs = []
    for index, url in enumerate(urls):
        keyed[index] = url
        host = url.split("/")[2] if "://" in url else ""
        if host in PERSISTENT_HOSTS:
            serial_pairs.append((index, url))
        else:
            parallel_pairs.append((index, url))

    ordered = {}
    if parallel_pairs:
        workers = 8
        with ThreadPoolExecutor(max_workers=min(workers, len(parallel_pairs))) as pool:
            for pair, result in zip(
                parallel_pairs,
                pool.map(
                    lambda item: _fetch(item[1], timeout, binary, headers, proxies, item[0], attempts),
                    parallel_pairs,
                ),
            ):
                ordered[pair[0]] = result
    for index, result in zip(
        [pair[0] for pair in serial_pairs],
        _serial(serial_pairs, timeout, binary, headers, proxies) if serial_pairs else [],
    ):
        ordered[index] = result

    results = [ordered[index] for index in range(len(urls))]
    json.dump({"results": results}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
