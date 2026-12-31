"""Records outgoing HTTP calls to loopback services made by Python tests
(requests, httpx, and the standard library's urllib.request and http.client),
for backend evidence (plan section 8). Loaded because the
runner puts this directory first on PYTHONPATH. It never raises into the test:
a failure in the hook is written to failures.ndjson and the call proceeds.
Credentials are never recorded: only whether Authorization or Cookie was present.

Blocked outbound connections (lib/evidence/agent-logs.ts): a call to a host outside loopback that
fails (no network, a name that does not resolve, the sandbox gateway's 403 with x-egress: denied)
is written to egress-<pid>.ndjson in phase 1 (host, port, method, path without the query, the
error, which process), so the authoring agent is told what its run could not reach. The call
itself is unchanged.

Declared host stubs (lib/evidence/authoring/stubs.ts): EVIDENCE_STUB_HOSTS maps outbound
hosts to loopback ports. A call this process makes to one of those hosts through requests,
httpx (sync or async), urllib.request or http.client goes to plain HTTP on 127.0.0.1 at that
port instead, where the capture script serves a fake (the original Host header is kept), as in
the Node hook. Each redirected call is written to stubs-<pid>.ndjson in phase 1, and a
redirected call that fails (nothing listening on the fake's port) is recorded as blocked
against the original host. A client that bypasses these libraries (aiohttp, a raw socket) is
not redirected and fails without network, recorded as blocked only when a hooked library
sees it. Nothing else is redirected, and the target is always loopback.
"""
import io
import json
import os
import re
import sys
import threading
import time

_DIR = os.environ.get("EVIDENCE_ARTIFACT_DIR")
_TEST_FILE = os.environ.get("EVIDENCE_TEST_FILE", "unknown")
# Set only in a timing-only repetition (docs/evidence-performance-plan.md section 5).
_PERF_RUN = os.environ.get("EVIDENCE_PERF_RUN", "")
_LIMIT = 64 * 1024
_KEEP = {"content-type", "cache-control", "etag", "vary", "content-length"}
_lock = threading.Lock()
_seq = [0]


def _sanitize_error_text(text):
    """An error's message can carry the whole URL it failed on (userinfo, query,
    fragment: a token in any of them). Records keep the stable class/code and a
    sanitized message: URLs lose userinfo, query and fragment, a bare
    query/fragment and a credential assignment are dropped/redacted. Applied
    centrally where records are written (_blocked, _note)."""
    s = str(text or "")

    def _url(m):
        scheme, rest = m.group(1) or "", m.group(2)
        trail = ""
        while rest and rest[-1] in ".,;:":
            trail, rest = rest[-1] + trail, rest[:-1]
        authority, sep, path = rest.partition("/")
        host = authority.rsplit("@", 1)[-1].split("?")[0].split("#")[0]
        path = re.split(r"[?#]", path)[0] if sep else ""
        return "%s//%s%s%s%s" % (scheme, host, sep, path, trail)

    s = re.sub(r"\b([a-z][a-z0-9+.-]*:)?//([^\s\"'<>()\[\]{}]+)", _url, s, flags=re.I)
    s = re.sub(r"[^\s/@:\"']+:[^\s/@:\"']+@", "", s)
    s = re.sub(r"\?[^\s\"'<>()\[\]{}]+", "", s)
    s = re.sub(r"#[^\s\"'<>()\[\]{}]*=[^\s\"'<>()\[\]{}]*", "", s)
    s = re.sub(r"\b(bearer|basic)\s+[^\s,;]+", r"\1 <redacted>", s, flags=re.I)
    s = re.sub(
        r"\b(access[_-]?token|api[_-]?key|auth|authorization|cookie|credential|"
        r"password|passwd|private[_-]?key|secret|session|token)(\s*[:=]\s*)[^\s,;&]+",
        r"\1\2<redacted>", s, flags=re.I)
    return s


def _note(where, err):
    try:
        raw = os.path.join(_DIR, "raw")
        os.makedirs(raw, exist_ok=True)
        # In a repetition the notes stay apart so they cannot crowd out phase 1's.
        name = ("perf-failures-%s.ndjson" % _PERF_RUN) if _PERF_RUN else "failures.ndjson"
        with open(os.path.join(raw, name), "a") as f:
            f.write(json.dumps({"where": where,
                                "reason": _sanitize_error_text(err)[:400]}) + "\n")
    except Exception:
        pass


def _run_shadowed():
    """Python imports one sitecustomize, and ours comes first: run the one it hides
    (Homebrew's adds its site-packages, others start coverage or error reporting)."""
    try:
        from importlib.machinery import PathFinder
        from importlib.util import module_from_spec

        here = os.path.dirname(os.path.realpath(__file__))
        rest = [p for p in sys.path if os.path.realpath(p or ".") != here]
        spec = PathFinder.find_spec("sitecustomize", rest)
        if spec and spec.loader:
            spec.loader.exec_module(module_from_spec(spec))
    except Exception as e:
        _note("shadowed-sitecustomize", e)


_run_shadowed()


_COUNT_RE =re.compile(r"^[0-9]{1,9}\Z")
_TIME_RE = re.compile(r"^[0-9]{1,9}(\.[0-9]{1,3})?\Z")


def _app_query(headers):
    """App-reported query numbers from X-Evidence-Query-Count / -Time-Ms, in a repetition only
    (phase 1 never reads them). Strict: a plain non-negative integer for the count (anything
    else, such as a list from a repeated header, a sign or an exponent, is ignored); the time
    is optional, may have up to three decimals, and is only kept with a valid count."""
    if not _PERF_RUN:
        return None
    try:
        found = {}
        for k, v in dict(headers or {}).items():
            name = str(k).lower()
            if name in ("x-evidence-query-count", "x-evidence-query-time-ms"):
                found[name] = v if isinstance(v, str) else None
        count = found.get("x-evidence-query-count")
        if count is None or not _COUNT_RE.match(count):
            return None
        t = found.get("x-evidence-query-time-ms")
        time_ms = int(round(float(t))) if t is not None and _TIME_RE.match(t) else None
        return {"count": int(count), "timeMs": time_ms}
    except Exception:
        return None


def _loopback(host):
    h = (host or "").strip("[]").lower()
    return h in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or h.endswith(".localhost")


def _text(data):
    if data is None:
        return None, 0, False
    if isinstance(data, str):
        data = data.encode("utf-8", "replace")
    elif not isinstance(data, (bytes, bytearray)):
        return None, 0, False
    return bytes(data[:_LIMIT]).decode("utf-8", "replace"), len(data), len(data) > _LIMIT


def _keep(headers):
    out = {}
    for k, v in dict(headers or {}).items():
        if str(k).lower() in _KEEP:
            out[str(k).lower()] = str(v)[:200]
    return out


def _has_auth(headers):
    return any(str(k).lower() in ("authorization", "cookie") for k in dict(headers or {}))


def _fnv(text):
    """FNV-1a over UTF-16 code units, equal to the Node hook's and the collector's."""
    h = 0x811C9DC5
    for unit in _utf16_units(text):
        h ^= unit
        h = (h * 0x01000193) & 0xFFFFFFFF
    return "%08x" % h


def _utf16_units(text):
    data = text.encode("utf-16-le", "surrogatepass")
    return [data[i] | (data[i + 1] << 8) for i in range(0, len(data), 2)]


def _epoch_ms(t_perf):
    """Wall-clock ms for a perf_counter reading, from one fixed offset per process."""
    return round((_EPOCH_AT_START + (t_perf - _PERF_AT_START)) * 1000.0, 3)


_EPOCH_AT_START = time.time()
_PERF_AT_START = time.perf_counter()


def _write(rec, t0, t1):
    try:
        raw = os.path.join(_DIR, "raw")
        os.makedirs(raw, exist_ok=True)
        with _lock:
            seq = _seq[0]
            _seq[0] += 1
        timing = {
            "durationMs": round((t1 - t0) * 1000.0, 3),
            "start": _epoch_ms(t0),
            "end": _epoch_ms(t1),
        }
        if _PERF_RUN:
            body = rec.get("requestBody")
            out = {
                "testFile": _TEST_FILE,
                "seq": seq,
                "method": rec["method"],
                "target": rec["target"],
                "bodyHash": _fnv(body) if isinstance(body, str) else None,
                "status": rec.get("status"),
            }
            app = rec.get("appQuery")
            if app:
                out["appQueryCount"] = app["count"]
                out["appQueryTimeMs"] = app["timeMs"]
            out.update(timing)
            name = "perf-http-%s-%d.ndjson" % (_PERF_RUN, os.getpid())
        else:
            out = dict(rec)
            out.pop("appQuery", None)
            out.update({"kind": "request-response", "testFile": _TEST_FILE, "seq": seq})
            out.update(timing)
            name = "http-%d.ndjson" % os.getpid()
        with open(os.path.join(raw, name), "a") as f:
            f.write(json.dumps(out) + "\n")
    except Exception as e:
        _note("write", e)


def _record(method, url, req_headers, req_body, status, res_headers, res_content, t0, t1):
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    if not _loopback(parts.hostname):
        return
    target = (parts.path or "/") + (("?" + parts.query) if parts.query else "")
    rb, rlen, rtrunc = _text(res_content)
    qb, qlen, qtrunc = _text(req_body)
    ct = None
    for k, v in dict(req_headers or {}).items():
        if str(k).lower() == "content-type":
            ct = str(v)[:200]
    _write({
        "method": method.upper(), "target": target[:2000], "hadAuth": _has_auth(req_headers),
        "requestContentType": ct, "requestBody": qb if qlen else None, "status": int(status),
        "responseHeaders": _keep(res_headers), "responseBody": rb if rlen else None,
        "responseBytes": rlen, "truncated": bool(rtrunc or qtrunc),
        "appQuery": _app_query(res_headers),
    }, t0, t1)


_blocked_count = [0]


def _process_label():
    try:
        import sys
        argv = [str(a) for a in sys.argv]
        test_file = os.environ.get("EVIDENCE_TEST_FILE", "")
        if test_file and (any(a.endswith(test_file) for a in argv) or "pytest" in " ".join(argv)):
            return "capture script"
        first = argv[0] if argv else ""
        try:
            rel = os.path.relpath(first) if first else ""
        except Exception:
            rel = first
        shown = rel if rel and not rel.startswith("..") else os.path.basename(first)
        return ("app server (python %s)" % (shown or "?"))[:120]
    except Exception:
        return "a Python process"


def _blocked(scheme, host, port, method, path, error):
    if _PERF_RUN or not _DIR or _blocked_count[0] >= 500:
        return
    try:
        if _loopback(host):
            return
        _blocked_count[0] += 1
        raw = os.path.join(_DIR, "raw")
        os.makedirs(raw, exist_ok=True)
        rec = {
            "source": "python",
            "process": _process_label(),
            "host": str(host or "").lower()[:253],
            "port": int(port or (443 if scheme == "https" else 80)),
            "protocol": scheme or "http",
            "method": str(method or "GET").upper()[:16],
            "path": str(path or "/").split("?")[0][:300],
            "error": _sanitize_error_text(error or "failed")[:200],
            "testFile": _TEST_FILE,
        }
        with _lock:
            with open(os.path.join(raw, "egress-%d.ndjson" % os.getpid()), "a") as f:
                f.write(json.dumps(rec) + "\n")
    except Exception as e:
        _note("egress", e)


def _blocked_url(method, url, error):
    try:
        from urllib.parse import urlsplit
        u = urlsplit(str(url))
        _blocked(u.scheme, u.hostname, u.port, method, u.path, error)
    except Exception as e:
        _note("egress", e)


# ---- declared host stubs (see the header)
_STUB_HOSTS = {}
_STUB_FILES = []
try:
    _v = json.loads(os.environ.get("EVIDENCE_STUB_HOSTS") or "{}")
    for _h, _p in (_v or {}).items():
        if isinstance(_h, str) and isinstance(_p, int) and 1024 <= _p <= 65535 \
                and not _loopback(_h):
            _STUB_HOSTS[_h.lower().rstrip(".")] = _p
    _f = json.loads(os.environ.get("EVIDENCE_STUB_FILES") or "[]")
    if isinstance(_f, list):
        _STUB_FILES = [x for x in _f if isinstance(x, str)][:20]
except Exception as _e:
    _note("stub-hosts", _e)
_stub_count = [0]


def _stub_hit(host, scheme, method, path):
    if _PERF_RUN or not _DIR or _stub_count[0] >= 1000:
        return
    try:
        _stub_count[0] += 1
        raw = os.path.join(_DIR, "raw")
        os.makedirs(raw, exist_ok=True)
        rec = {
            "kind": "host",
            "files": _STUB_FILES,
            "pattern": host,
            "hits": 1,
            "urls": ["%s %s://%s%s" % (str(method or "GET").upper()[:16], scheme, host,
                                        str(path or "/").split("?")[0][:250])],
        }
        with _lock:
            with open(os.path.join(raw, "stubs-%d.ndjson" % os.getpid()), "a") as f:
                f.write(json.dumps(rec) + "\n")
    except Exception as e:
        _note("stub-hosts", e)


def _stub_redirect(url):
    """(new_url, host, scheme, path) when `url` names a declared host, else None."""
    if not _STUB_HOSTS:
        return None
    try:
        from urllib.parse import urlsplit, urlunsplit
        u = urlsplit(str(url))
        if u.scheme not in ("http", "https") or not u.hostname:
            return None
        host = u.hostname.lower().rstrip(".")
        port = _STUB_HOSTS.get(host)
        if not port:
            return None
        new = urlunsplit(("http", "127.0.0.1:%d" % port, u.path or "/", u.query, ""))
        return new, host, u.scheme, u.path or "/"
    except Exception as e:
        _note("stub-hosts", e)
        return None


def _error_text(e):
    try:
        parts = [type(e).__name__]
        inner = e
        for _ in range(4):
            inner = getattr(inner, "reason", None) or getattr(inner, "__cause__", None) or \
                getattr(inner, "__context__", None)
            if inner is None:
                break
            parts.append(type(inner).__name__)
        msg = _sanitize_error_text(e)[:120]
        return ": ".join(dict.fromkeys(parts)) + (": %s" % msg if msg else "")
    except Exception:
        return "failed"


def _denied(status, headers):
    try:
        h = {str(k).lower(): v for k, v in dict(headers or {}).items()}
        if status == 403 and str(h.get("x-egress", "")).lower() == "denied":
            return "refused by the sandbox (%s)" % str(h.get("x-egress-reason", "no network"))[:80]
    except Exception:
        pass
    return None


# Set while a requests call is in flight: requests reaches http.client through urllib3, and its
# call is recorded by its own hook, so the http.client hook leaves it alone.
_in_client = threading.local()
# The most of a standard-library response the hook reads ahead to record it (and serves again).
_BUFFER_MAX = 8 * 1024 * 1024

def _run_shadowed():
    """Python loads one sitecustomize, and this one hides the interpreter's own, which can
    add the directory its packages are in (Homebrew's does): run it as Python would have."""
    here = os.path.realpath(os.path.dirname(os.path.abspath(__file__)))
    for entry in list(sys.path):
        path = os.path.join(entry, "sitecustomize.py")
        if os.path.realpath(entry) == here or not os.path.isfile(path):
            continue
        with open(path, "rb") as f:
            code = compile(f.read(), path, "exec")
        exec(code, {"__name__": "sitecustomize", "__file__": path, "__builtins__": __builtins__})
        return


try:
    _run_shadowed()
except Exception as e:
    if _DIR:
        _note("sitecustomize", e)

if _DIR:
    try:
        import requests.sessions as _rs

        _orig_send = _rs.Session.send

        def _send(self, request, **kwargs):
            t0 = time.perf_counter()
            redir = _stub_redirect(request.url)
            orig_url = request.url
            if redir:
                request.url = redir[0]
                try:
                    request.headers["Host"] = redir[1]
                except Exception:
                    pass
                _stub_hit(redir[1], redir[2], request.method, redir[3])
            _in_client.on = True
            try:
                response = _orig_send(self, request, **kwargs)
            except Exception as e:
                _blocked_url(request.method, orig_url, _error_text(e))
                raise
            finally:
                _in_client.on = False
            if redir:
                return response
            try:
                d = _denied(response.status_code, response.headers)
                if d:
                    _blocked_url(request.method, request.url, d)
            except Exception:
                pass
            try:
                content = response.content
                t1 = time.perf_counter()
                _record(request.method or "GET", request.url, request.headers, request.body,
                        response.status_code, response.headers, content, t0, t1)
            except Exception as e:
                _note("requests", e)
            return response

        _rs.Session.send = _send
    except Exception:
        pass
    try:
        import httpx as _hx

        _orig_hsend = _hx.Client.send

        def _hredirect(request):
            redir = _stub_redirect(str(request.url))
            if not redir:
                return None
            orig_url = str(request.url)
            request.url = _hx.URL(redir[0])
            try:
                request.headers["host"] = redir[1]
            except Exception:
                pass
            _stub_hit(redir[1], redir[2], request.method, redir[3])
            return orig_url

        def _hsend(self, request, *args, **kwargs):
            t0 = time.perf_counter()
            orig_url = _hredirect(request)
            try:
                response = _orig_hsend(self, request, *args, **kwargs)
            except Exception as e:
                _blocked_url(request.method, orig_url or str(request.url), _error_text(e))
                raise
            if orig_url:
                return response
            d = _denied(response.status_code, response.headers)
            if d:
                _blocked_url(request.method, str(request.url), d)
            try:
                response.read()
                t1 = time.perf_counter()
                _record(request.method, str(request.url), request.headers, request.content,
                        response.status_code, response.headers, response.content, t0, t1)
            except Exception as e:
                _note("httpx", e)
            return response

        _hx.Client.send = _hsend
        _orig_hasend = _hx.AsyncClient.send

        async def _hasend(self, request, *args, **kwargs):
            t0 = time.perf_counter()
            orig_url = _hredirect(request)
            try:
                response = await _orig_hasend(self, request, *args, **kwargs)
            except Exception as e:
                _blocked_url(request.method, orig_url or str(request.url), _error_text(e))
                raise
            if orig_url:
                return response
            d = _denied(response.status_code, response.headers)
            if d:
                _blocked_url(request.method, str(request.url), d)
            try:
                await response.aread()
                t1 = time.perf_counter()
                _record(request.method, str(request.url), request.headers, request.content,
                        response.status_code, response.headers, response.content, t0, t1)
            except Exception as e:
                _note("httpx", e)
            return response

        _hx.AsyncClient.send = _hasend
    except Exception:
        pass
    # The standard library (urllib.request and http.client): what a script uses in a repository
    # that has neither requests nor httpx. The response is read ahead when its Content-Length is
    # known and at most _BUFFER_MAX, recorded, and served again to the caller from memory; a
    # response without a length (chunked, a stream) is not read ahead and not recorded, so a
    # stream is never held up.
    try:
        import http.client as _hc

        _orig_request = _hc.HTTPConnection.request
        _orig_getresponse = _hc.HTTPConnection.getresponse
        _orig_connect = _hc.HTTPConnection.connect
        _orig_sconnect = _hc.HTTPSConnection.connect if hasattr(_hc, "HTTPSConnection") else None

        def _stub_mark(self, scheme):
            """Rewrite a declared host to its fake; returns (host, scheme) or None."""
            mark = getattr(self, "_gitapprove_stub", None)
            if mark:
                return mark
            host = str(self.host or "").lower().rstrip(".")
            port = _STUB_HOSTS.get(host)
            if not port or getattr(_in_client, "on", False):
                return None
            mark = (host, scheme, self.port or (443 if scheme == "https" else 80))
            self._gitapprove_stub = mark
            self.host = "127.0.0.1"
            self.port = port
            return mark

        def _connect_wrapper(orig, scheme):
            def _connect(self, *args, **kwargs):
                mark = _stub_mark(self, scheme)
                try:
                    # A declared host's fake speaks plain HTTP: skip the TLS wrap.
                    if mark and scheme == "https":
                        return _orig_connect(self, *args, **kwargs)
                    return orig(self, *args, **kwargs)
                except Exception as e:
                    # HTTPSConnection.connect calls HTTPConnection.connect: the outer one records.
                    if scheme == "https" or not isinstance(self, getattr(_hc, "HTTPSConnection", ())):
                        seen = getattr(e, "_gitapprove_evidence_seen", False)
                    else:
                        seen = True
                    if not seen and not getattr(_in_client, "on", False):
                        pending = getattr(self, "_gitapprove_evidence", None)
                        method = pending[1] if pending else "GET"
                        url = str(pending[2]) if pending else "/"
                        try:
                            e._gitapprove_evidence_seen = True
                        except Exception:
                            pass
                        _blocked(mark[1] if mark else scheme,
                                 mark[0] if mark else self.host,
                                 mark[2] if mark else self.port, method,
                                 url if url.startswith("/") else "/", _error_text(e))
                    raise
            return _connect

        def _hc_request(self, method, url, body=None, headers={}, **kwargs):
            mark = None
            if not getattr(_in_client, "on", False):
                scheme = "https" if isinstance(self, getattr(_hc, "HTTPSConnection", ())) else "http"
                mark = _stub_mark(self, scheme)
                if mark:
                    headers = dict(headers or {})
                    if not any(str(k).lower() == "host" for k in headers):
                        headers["Host"] = mark[0]
                    _stub_hit(mark[0], mark[1], method, str(url).split("?")[0])
                try:
                    self._gitapprove_evidence = (
                        time.perf_counter(), method, url, body, dict(headers or {}))
                except Exception as e:
                    _note("http.client", e)
            try:
                return _orig_request(self, method, url, body, headers, **kwargs)
            except Exception as e:
                if not getattr(e, "_gitapprove_evidence_seen", False) and not getattr(
                        _in_client, "on", False):
                    # The connect wrapper records a connect failure; a failure after it
                    # (the far end went away mid-request) is recorded here, once.
                    try:
                        e._gitapprove_evidence_seen = True
                    except Exception:
                        pass
                    if mark:
                        _blocked(mark[1], mark[0], mark[2], method,
                                 str(url).split("?")[0] if str(url).startswith("/") else "/",
                                 _error_text(e))
                    elif not _loopback(self.host):
                        scheme = "https" if isinstance(
                            self, getattr(_hc, "HTTPSConnection", ())) else "http"
                        _blocked(scheme, self.host, self.port, method,
                                 str(url).split("?")[0] if str(url).startswith("/") else "/",
                                 _error_text(e))
                raise

        def _hc_getresponse(self, *args, **kwargs):
            try:
                response = _orig_getresponse(self, *args, **kwargs)
            except Exception as e:
                # A failure reading the response (the far end closed, a bad status line):
                # a blocked call when the host is outside loopback, recorded once.
                pending = getattr(self, "_gitapprove_evidence", None)
                self._gitapprove_evidence = None
                if pending is not None and not getattr(_in_client, "on", False):
                    mark = getattr(self, "_gitapprove_stub", None)
                    if mark:
                        _blocked(mark[1], mark[0], mark[2], pending[1],
                                 str(pending[2]).split("?")[0]
                                 if str(pending[2]).startswith("/") else "/",
                                 _error_text(e))
                    elif not _loopback(self.host):
                        scheme = "https" if isinstance(
                            self, getattr(_hc, "HTTPSConnection", ())) else "http"
                        _blocked(scheme, self.host, self.port, pending[1],
                                 str(pending[2]).split("?")[0]
                                 if str(pending[2]).startswith("/") else "/",
                                 _error_text(e))
                raise
            pending = getattr(self, "_gitapprove_evidence", None)
            if pending is None:
                return response
            self._gitapprove_evidence = None
            try:
                t0, method, url, body, headers = pending
                if getattr(self, "_gitapprove_stub", None):
                    return response
                if not _loopback(self.host):
                    d = _denied(response.status, dict(response.msg.items()))
                    if d:
                        scheme = "https" if isinstance(self, getattr(_hc, "HTTPSConnection", ())) else "http"
                        _blocked(scheme, self.host, self.port, method,
                                 str(url) if str(url).startswith("/") else "/", d)
                    return response
                length = response.length
                if length is None or length > _BUFFER_MAX:
                    _note("http.client", "%s %s not recorded: the response has no length or is over %d bytes"
                          % (method, str(url)[:200], _BUFFER_MAX))
                    return response
                data = response.read()
                response.fp = io.BytesIO(data)
                response.length = len(data)
                t1 = time.perf_counter()
                full = url if "://" in str(url) else "http://%s:%d%s" % (self.host, self.port, url)
                _record(method or "GET", full, headers, body, response.status,
                        dict(response.msg.items()), data, t0, t1)
            except Exception as e:
                _note("http.client", e)
            return response

        _hc.HTTPConnection.request = _hc_request
        _hc.HTTPConnection.getresponse = _hc_getresponse
        _hc.HTTPConnection.connect = _connect_wrapper(_orig_connect, "http")
        if _orig_sconnect is not None:
            _hc.HTTPSConnection.connect = _connect_wrapper(_orig_sconnect, "https")
    except Exception:
        pass


# ---- server side: per-request query counting (docs/evidence-performance-plan.md section 4)
#
# Timing-only repetitions ONLY (EVIDENCE_PERF_RUN set; phase 1 is left untouched,
# nothing is patched and nothing is imported). Mirrors runner/hooks/node-http.cjs:
# each incoming HTTP request runs inside a contextvars context, calls on database
# drivers are counted and timed while a context is active, and one record per
# request is appended to raw/perf-server-<run>-<pid>.ndjson with
# {method, target, start, end, queryCount, queryTimeMs, hooked}. Query text is
# never recorded. Nothing here may break the server it observes.
#
# Nothing is imported by this file except the module that is being patched, and
# only after the application itself imported it: a meta path finder wraps the
# loader of each watched module and patches it once its import has completed.
#  - servers: http.server (Werkzeug/Flask dev server and any BaseHTTPRequestHandler),
#    wsgiref (wsgiref.simple_server, Django runserver), uvicorn (ASGI), hypercorn (ASGI).
#  - drivers: sqlite3, psycopg (3), psycopg2, pymysql, asyncpg; aiosqlite only marks a gap.
if _DIR and _PERF_RUN:
    import contextvars
    import sys

    _MAX_SERVER_RECORDS = 50000
    _ctx = contextvars.ContextVar("gitapprove_evidence_request", default=None)
    # True while a driver call made by the hook's own wrapper is running, so that a
    # driver method calling another wrapped method (Connection.execute -> Cursor.execute)
    # is counted once.
    _in_driver = contextvars.ContextVar("gitapprove_evidence_in_driver", default=False)
    _state_lock = threading.Lock()

    class _State(object):
        any = False  # some driver has been patched
        gen = 0  # bumped whenever a driver is patched: a request that sees it move was hooked part way
        gap = False  # a connection or cursor was created that cannot be counted
        records = 0

    # Requests in flight. A driver call made where no request context is visible (a
    # worker thread, aiosqlite) while one is in flight may belong to it: those
    # requests are marked as gaps, since their count is then too low.
    _active = set()

    def _gap_active():
        with _state_lock:
            for r in _active:
                r.gap = True

    def _patched_driver():
        with _state_lock:
            _State.any = True
            _State.gen += 1

    def _gap(why):
        if not _State.gap:
            _State.gap = True
            _note("query-hook", "uncounted driver object: " + why)

    class _Req(object):
        """One HTTP request: its query count and time, and the state hooked is judged by."""

        def __init__(self):
            self.count = 0
            self.time = 0.0
            self.start = None
            self.done = False
            self.gap = False
            self.lock = threading.Lock()

        def begin(self):
            self.start = time.perf_counter()
            self.any0 = _State.any
            self.gen0 = _State.gen
            with _state_lock:
                _active.add(self)

        def finish(self, method, target):
            """Write the record, once. A request that never began is not recorded."""
            try:
                with _state_lock:
                    _active.discard(self)
                with self.lock:
                    if self.done or self.start is None or not method or not target:
                        return
                    self.done = True
                    count, spent = self.count, self.time
                end = time.perf_counter()
                if _State.records >= _MAX_SERVER_RECORDS:
                    return
                _State.records += 1
                raw = os.path.join(_DIR, "raw")
                os.makedirs(raw, exist_ok=True)
                rec = {
                    "method": str(method).upper(),
                    "target": str(target)[:2000],
                    "start": _epoch_ms(self.start),
                    "end": _epoch_ms(end),
                    "queryCount": count,
                    "queryTimeMs": int(round(spent * 1000.0)),
                    # A driver patched during the request (a module imported lazily)
                    # was hooked part way: calls before that were not counted.
                    "hooked": bool(self.any0 and _State.gen == self.gen0 and not _State.gap and not self.gap),
                }
                name = "perf-server-%s-%d.ndjson" % (_PERF_RUN, os.getpid())
                with _lock:
                    with open(os.path.join(raw, name), "a") as f:
                        f.write(json.dumps(rec) + "\n")
            except Exception as e:
                _note("server-record", e)

    def _enter():
        """Start counting one driver call; None when it is not to be counted."""
        try:
            if _in_driver.get():
                return None
            ctx = _ctx.get()
            if ctx is None:
                if _active:
                    _gap_active()
                return None
            with ctx.lock:
                ctx.count += 1
            return (ctx, _in_driver.set(True), time.perf_counter())
        except Exception:
            return None

    def _leave(st):
        if st is None:
            return
        try:
            elapsed = time.perf_counter() - st[2]
            _in_driver.reset(st[1])
            if st[0] is not None:
                with st[0].lock:
                    st[0].time += elapsed
        except Exception:
            pass

    def _guard():
        """Run a driver call without counting it or anything it calls (housekeeping)."""
        try:
            if _in_driver.get():
                return None
            return (None, _in_driver.set(True), time.perf_counter())
        except Exception:
            return None

    _PATCHED = "_gitapprove_evidence_patched"

    def _wrap_method(owner, name, skip=None, count=True):
        """Count calls of owner.name (plain or async def), once per owner. With
        count=False the call is only shielded: nothing inside it is counted."""
        desc = owner.__dict__.get(name)
        if not callable(desc) or getattr(desc, _PATCHED, False) or not hasattr(desc, "__code__"):
            return False
        orig = desc
        enter = _enter if count else _guard
        if orig.__code__.co_flags & 0x80:  # CO_COROUTINE

            async def wrapped(*a, **k):
                st = None if (skip is not None and skip(a)) else enter()
                try:
                    return await orig(*a, **k)
                finally:
                    _leave(st)

        else:

            def wrapped(*a, **k):
                st = None if (skip is not None and skip(a)) else enter()
                try:
                    return orig(*a, **k)
                finally:
                    _leave(st)

        try:
            wrapped.__name__ = orig.__name__
            wrapped.__qualname__ = getattr(orig, "__qualname__", orig.__name__)
            wrapped.__doc__ = orig.__doc__
        except Exception:
            pass
        setattr(wrapped, _PATCHED, True)
        setattr(owner, name, wrapped)
        return True

    def _owner(cls, name):
        for c in cls.__mro__:
            if name in c.__dict__:
                return c
        return None

    def _mix(cache, mixin, factory):
        """A subclass of `factory` with `mixin` first, or factory when it already has it."""
        if issubclass(factory, mixin):
            return factory
        sub = cache.get(factory)
        if sub is None:
            sub = type(factory.__name__, (mixin, factory), {"__module__": factory.__module__})
            cache[factory] = sub
        return sub

    def _defines(cls, name, *skip):
        """True when a class of cls's MRO other than `skip` defines `name`."""
        return any(name in c.__dict__ for c in cls.__mro__ if c not in skip and c is not object)

    def _count_returned(cur, cache, mixin, what):
        """The application's own cursor() override made this cursor: keep its type and
        count it by moving it to a subclass of its own class. Types whose layout does
        not allow that make the request a gap."""
        try:
            if isinstance(cur, mixin):
                return
            cur.__class__ = _mix(cache, mixin, type(cur))
        except Exception:
            _gap(what + " cursor returned by an overridden cursor()")

    # ---- sqlite3: C types cannot be patched, so connect() injects a counting
    # Connection subclass (and the connection hands out counting cursors).
    def _patch_sqlite3(mod):
        if getattr(mod.connect, _PATCHED, False):
            return
        conns, curs = {}, {}

        class _CountingCursor(object):
            def execute(self, *a, **k):
                st = _enter()
                try:
                    return super().execute(*a, **k)
                finally:
                    _leave(st)

            def executemany(self, *a, **k):
                st = _enter()
                try:
                    return super().executemany(*a, **k)
                finally:
                    _leave(st)

            def executescript(self, *a, **k):
                st = _enter()
                try:
                    return super().executescript(*a, **k)
                finally:
                    _leave(st)

        class _CountingConnection(object):
            def execute(self, *a, **k):
                st = _enter()
                try:
                    return super().execute(*a, **k)
                finally:
                    _leave(st)

            def executemany(self, *a, **k):
                st = _enter()
                try:
                    return super().executemany(*a, **k)
                finally:
                    _leave(st)

            def executescript(self, *a, **k):
                st = _enter()
                try:
                    return super().executescript(*a, **k)
                finally:
                    _leave(st)

            def cursor(self, *a, **k):
                # Only when no class between this mixin and sqlite3.Connection defines
                # cursor() is a counting factory handed in; otherwise the application's
                # own cursor() runs unchanged and what it returns is counted afterwards.
                if _defines(type(self), "cursor", _CountingConnection, mod.Connection):
                    cur = super().cursor(*a, **k)
                    _count_returned(cur, curs, _CountingCursor, "sqlite3")
                    return cur
                try:
                    f = a[0] if a else k.get("factory")
                    if f is None:
                        f = _mix(curs, _CountingCursor, mod.Cursor)
                    elif isinstance(f, type) and issubclass(f, mod.Cursor):
                        f = _mix(curs, _CountingCursor, f)
                    else:
                        _gap("sqlite3 cursor factory")
                        return super().cursor(*a, **k)
                    k.pop("factory", None)
                    a = a[1:]
                except Exception as e:
                    _note("query-hook", e)
                    return super().cursor(*a, **k)
                return super().cursor(f, *a, **k)

        def conn_class(factory):
            if factory is None:
                return _mix(conns, _CountingConnection, mod.Connection)
            if isinstance(factory, type) and issubclass(factory, mod.Connection):
                return _mix(conns, _CountingConnection, factory)
            _gap("sqlite3 connection factory")
            return factory

        orig = mod.connect

        def connect(*args, **kwargs):
            try:
                if len(args) > 5:  # factory passed positionally (deprecated in 3.13)
                    args = args[:5] + (conn_class(args[5]),) + args[6:]
                else:
                    kwargs = dict(kwargs)
                    kwargs["factory"] = conn_class(kwargs.get("factory"))
            except Exception as e:
                _note("query-hook", e)
            return orig(*args, **kwargs)

        setattr(connect, _PATCHED, True)
        connect.__doc__ = getattr(orig, "__doc__", None)
        mod.connect = connect
        dbapi2 = getattr(mod, "dbapi2", None)  # Django and SQLAlchemy call dbapi2.connect
        if dbapi2 is not None and getattr(dbapi2, "connect", None) is orig:
            dbapi2.connect = connect
        _patched_driver()

    # ---- psycopg2 (C): connect() injects a Connection subclass whose cursors are counted.
    def _patch_psycopg2(mod):
        ext = mod.extensions
        if getattr(mod.connect, _PATCHED, False):
            return
        conns, curs = {}, {}

        class _CountingCursor(object):
            def execute(self, *a, **k):
                st = _enter()
                try:
                    return super().execute(*a, **k)
                finally:
                    _leave(st)

            def executemany(self, *a, **k):
                st = _enter()
                try:
                    return super().executemany(*a, **k)
                finally:
                    _leave(st)

            def callproc(self, *a, **k):
                st = _enter()
                try:
                    return super().callproc(*a, **k)
                finally:
                    _leave(st)

        def cursor_class(f):
            if isinstance(f, type) and issubclass(f, ext.cursor):
                return _mix(curs, _CountingCursor, f)
            _gap("psycopg2 cursor factory")
            return f

        class _CountingConnection(object):
            def cursor(self, *a, **k):
                # DictConnection, RealDictConnection, NamedTupleConnection and
                # LoggingConnection (and the application's own subclasses) choose the
                # cursor class in their own cursor(): it runs unchanged and what it
                # returns is counted afterwards. Only a plain connection is handed a
                # counting factory.
                if _defines(type(self), "cursor", _CountingConnection, ext.connection):
                    cur = super().cursor(*a, **k)
                    _count_returned(cur, curs, _CountingCursor, "psycopg2")
                    return cur
                try:
                    if len(a) > 1:
                        a = list(a)
                        a[1] = cursor_class(a[1] or self.cursor_factory or ext.cursor)
                    else:
                        k["cursor_factory"] = cursor_class(
                            k.get("cursor_factory") or self.cursor_factory or ext.cursor
                        )
                except Exception as e:
                    _note("query-hook", e)
                return super().cursor(*a, **k)

        def conn_class(f):
            if f is None:
                return _mix(conns, _CountingConnection, ext.connection)
            if isinstance(f, type) and issubclass(f, ext.connection):
                return _mix(conns, _CountingConnection, f)
            _gap("psycopg2 connection factory")
            return f

        orig = mod.connect

        def connect(*args, **kwargs):
            try:
                if len(args) > 1:
                    args = (args[0], conn_class(args[1])) + tuple(args[2:])
                else:
                    kwargs = dict(kwargs)
                    kwargs["connection_factory"] = conn_class(kwargs.get("connection_factory"))
            except Exception as e:
                _note("query-hook", e)
            return orig(*args, **kwargs)

        setattr(connect, _PATCHED, True)
        mod.connect = connect
        _patched_driver()

    # ---- pure Python drivers: patch the methods in place.
    def _patch_classes(classes, names, skip=None, count=True):
        done = False
        for cls in classes:
            if not isinstance(cls, type):
                continue
            for name in names:
                owner = _owner(cls, name)
                if owner is not None:
                    done = _wrap_method(owner, name, skip, count) or done
        return done

    def _patch_psycopg(mod):
        classes = [
            getattr(mod, n)
            for n in dir(mod)
            if n.endswith("Cursor") and isinstance(getattr(mod, n, None), type)
        ]
        if _patch_classes(classes, ("execute", "executemany")):
            _patched_driver()

    def _patch_pymysql(mod):
        cursors = getattr(mod, "cursors", None)
        if cursors is not None and _patch_classes([cursors.Cursor], ("execute", "executemany")):
            _patched_driver()

    def _asyncpg_txn_control(args):
        # Connection.execute is also what asyncpg's transaction() uses for BEGIN,
        # COMMIT, ROLLBACK and savepoints: those are not the application's queries.
        try:
            q = args[1] if len(args) > 1 else None
            return (
                isinstance(q, str)
                and len(q) < 120
                and q.lstrip()[:8].upper().startswith(("BEGIN", "COMMIT", "ROLLBACK", "SAVEPOIN", "RELEASE"))
            )
        except Exception:
            return False

    def _patch_asyncpg(mod):
        done = False
        conn = getattr(mod, "Connection", None)
        if isinstance(conn, type):
            done = _patch_classes([conn], ("fetch", "fetchrow", "fetchval", "fetchmany", "executemany")) or done
            done = _patch_classes([conn], ("execute",), _asyncpg_txn_control) or done
            # Housekeeping that runs queries through the methods above (Pool.release ->
            # Connection.reset -> execute(reset query); LISTEN through fetch) is not the
            # application's.
            _patch_classes([conn], ("reset", "_reset", "add_listener", "remove_listener"), None, False)
        stmt = getattr(getattr(mod, "prepared_stmt", None), "PreparedStatement", None)
        if isinstance(stmt, type):
            done = _patch_classes([stmt], ("fetch", "fetchrow", "fetchval", "fetchmany", "executemany")) or done
        if done:
            _patched_driver()

    def _patch_aiosqlite(mod):
        # Its sqlite3 calls run in a worker thread that carries no request context.
        _gap("aiosqlite is loaded")

    # ---- servers
    def _target(path):
        return (path or "")[:2000]

    def _patch_http_server(mod):
        cls = mod.BaseHTTPRequestHandler
        if getattr(cls.handle_one_request, _PATCHED, False):
            return
        orig_handle, orig_parse = cls.handle_one_request, cls.parse_request

        def parse_request(self):
            ok = orig_parse(self)
            try:
                ctx = _ctx.get()
                # The request line and headers are in: the request starts here, not
                # when handle_one_request began waiting (keep-alive idle time).
                if ok and ctx is not None and getattr(ctx, "owner", None) is self and ctx.start is None:
                    ctx.begin()
            except Exception as e:
                _note("server-hook", e)
            return ok

        def handle_one_request(self):
            try:
                if _ctx.get() is not None:
                    return orig_handle(self)
                ctx = _Req()
                ctx.owner = self
                token = _ctx.set(ctx)
            except Exception as e:
                _note("server-hook", e)
                return orig_handle(self)
            try:
                return orig_handle(self)
            finally:
                try:
                    _ctx.reset(token)
                    ctx.finish(getattr(self, "command", None), _target(getattr(self, "path", None)))
                except Exception as e:
                    _note("server-hook", e)

        setattr(parse_request, _PATCHED, True)
        setattr(handle_one_request, _PATCHED, True)
        cls.parse_request = parse_request
        cls.handle_one_request = handle_one_request

    def _patch_wsgiref(mod):
        cls = mod.BaseHandler
        if getattr(cls.run, _PATCHED, False):
            return
        orig = cls.run

        def run(self, application):
            try:
                if _ctx.get() is not None:
                    return orig(self, application)
                ctx = _Req()
                ctx.begin()
                token = _ctx.set(ctx)
            except Exception as e:
                _note("server-hook", e)
                return orig(self, application)
            try:
                return orig(self, application)
            finally:
                try:
                    _ctx.reset(token)
                    rh = getattr(self, "request_handler", None)
                    env = getattr(self, "environ", None) or {}
                    method = getattr(rh, "command", None) or env.get("REQUEST_METHOD")
                    target = getattr(rh, "path", None)
                    if not target and env:
                        target = (env.get("SCRIPT_NAME", "") + env.get("PATH_INFO", "")) or "/"
                        if env.get("QUERY_STRING"):
                            target += "?" + env["QUERY_STRING"]
                    ctx.finish(method, _target(target))
                except Exception as e:
                    _note("server-hook", e)

        setattr(run, _PATCHED, True)
        cls.run = run

    async def _asgi_run(call, scope, receive, send):
        """Run one ASGI call; an http scope gets a request context."""
        try:
            hooked = scope.get("type") == "http" and _ctx.get() is None
            if hooked:
                ctx = _Req()
                ctx.begin()
                method = scope.get("method") or "GET"
                raw = scope.get("raw_path")
                path = (
                    raw.decode("latin-1")
                    if isinstance(raw, (bytes, bytearray))
                    else scope.get("path", "/")
                )
                qs = scope.get("query_string") or b""
                target = _target(path + (("?" + bytes(qs).decode("latin-1")) if qs else ""))
                token = _ctx.set(ctx)
        except Exception as e:
            _note("server-hook", e)
            hooked = False
        if not hooked:
            return await call(scope, receive, send)

        async def send_hooked(message):
            await send(message)
            try:
                if message.get("type") == "http.response.body" and not message.get("more_body"):
                    ctx.finish(method, target)
            except Exception as e:
                _note("server-hook", e)

        try:
            return await call(scope, receive, send_hooked)
        finally:
            try:
                _ctx.reset(token)
            except Exception:
                pass
            # An app that failed or never finished its response: end at its return.
            ctx.finish(method, target)

    def _patch_uvicorn(mod):
        cfg = mod.Config
        if getattr(cfg.load, _PATCHED, False):
            return
        orig = cfg.load

        def load(self, *a, **k):
            result = orig(self, *a, **k)
            try:
                # A WSGI app runs in a thread pool that may not carry the context.
                if not getattr(self, "_gitapprove_evidence", False) and self.interface != "wsgi":
                    app = self.loaded_app

                    async def hooked_app(scope, receive, send):
                        return await _asgi_run(app, scope, receive, send)

                    self.loaded_app = hooked_app
                    self._gitapprove_evidence = True
            except Exception as e:
                _note("server-hook", e)
            return result

        setattr(load, _PATCHED, True)
        cfg.load = load

    def _patch_hypercorn(mod):
        cls = mod.ASGIWrapper
        if getattr(cls.__call__, _PATCHED, False):
            return
        orig = cls.__call__

        async def call(self, scope, receive, send, *rest):
            return await _asgi_run(lambda s, r, sd: orig(self, s, r, sd, *rest), scope, receive, send)

        setattr(call, _PATCHED, True)
        cls.__call__ = call

    _WATCH = {
        "http.server": _patch_http_server,
        "wsgiref.handlers": _patch_wsgiref,
        "uvicorn.config": _patch_uvicorn,
        "hypercorn.app_wrappers": _patch_hypercorn,
        "sqlite3": _patch_sqlite3,
        "psycopg": _patch_psycopg,
        "psycopg2": _patch_psycopg2,
        "pymysql": _patch_pymysql,
        "asyncpg": _patch_asyncpg,
        "aiosqlite": _patch_aiosqlite,
    }

    def _apply(name, module):
        try:
            _WATCH[name](module)
        except Exception as e:
            _note("query-hook:" + name, e)

    class _Finder(object):
        """Patches a watched module right after its import completed. It never imports
        anything: it asks the other finders for the spec and wraps the loader."""

        _busy = threading.local()

        def find_spec(self, name, path=None, target=None):
            if name not in _WATCH or getattr(self._busy, "name", None) == name:
                return None
            self._busy.name = name
            try:
                spec = None
                for finder in sys.meta_path:
                    if finder is self or not hasattr(finder, "find_spec"):
                        continue
                    spec = finder.find_spec(name, path, target)
                    if spec is not None:
                        break
            finally:
                self._busy.name = None
            loader = getattr(spec, "loader", None)
            if loader is None or isinstance(loader, type) or not hasattr(loader, "exec_module"):
                return spec
            orig_exec = loader.exec_module

            def exec_module(module):
                try:
                    orig_exec(module)
                finally:
                    # A loader shared by several modules (zipimporter) must not keep
                    # this wrapper once it has served `name`.
                    if getattr(module, "__name__", None) == name:
                        try:
                            if getattr(loader, "__dict__", {}).get("exec_module") is exec_module:
                                del loader.exec_module
                        except Exception:
                            pass
                if getattr(module, "__name__", None) == name:
                    _apply(name, module)

            try:
                loader.exec_module = exec_module
            except Exception as e:
                _note("import-hook", e)
            return spec

    try:
        sys.meta_path.insert(0, _Finder())
        for _name in list(_WATCH):
            if _name in sys.modules:  # imported before this file ran
                _apply(_name, sys.modules[_name])
    except Exception as e:
        _note("import-hook", e)
