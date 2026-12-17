// Evidence HTTP capture for Go tests (docs/evidence-performance-plan.md section 17).
//
// This file is NOT part of any module. The runner (runner/src/lang/go.ts) adds it
// to package net/http of the installed Go toolchain with `go test -overlay`, next
// to a copy of the toolchain's own file that declares Transport.RoundTrip, with
// that method renamed to evidenceInnerRoundTrip (whatever its body is, so this
// works across Go versions); the exported RoundTrip is defined here.
// Every request made through an http.Transport (http.Get, http.DefaultClient,
// httptest's srv.Client(), a custom http.Client) to a loopback host is recorded in the same NDJSON formats as runner/hooks/node-http.cjs:
// `http-<pid>.ndjson` exchanges in phase 1 and `perf-http-<run>-<pid>.ndjson`
// timing samples in a repetition (EVIDENCE_PERF_RUN set). Credentials are never
// recorded, only whether an Authorization or Cookie header was present.
//
// It never panics into the test and never changes what the test sees: the
// request is passed on unchanged (a shallow copy only when a streaming body has
// to be tee'd) and the response is returned with its body wrapped by a reader
// that passes every byte and error through. Requests that do not use a
// Transport (httptest.NewRecorder, handlers called directly) are not captured.
//
//go:build !js

package http

import (
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const evidenceLimit = 64 * 1024

type evidenceConfig struct {
	ok       bool
	raw      string
	testFile string
	perfRun  string
}

var (
	evidenceOnce sync.Once
	evidenceCfg  evidenceConfig
	evidenceSeq  atomic.Int64
	evidenceDir  sync.Once
)

func evidenceConf() *evidenceConfig {
	evidenceOnce.Do(func() {
		dir := os.Getenv("EVIDENCE_ARTIFACT_DIR")
		if dir == "" {
			return
		}
		tf := os.Getenv("EVIDENCE_TEST_FILE")
		if tf == "" {
			tf = "unknown"
		}
		evidenceCfg = evidenceConfig{
			ok:       true,
			raw:      dir + string(os.PathSeparator) + "raw",
			testFile: tf,
			perfRun:  os.Getenv("EVIDENCE_PERF_RUN"),
		}
	})
	return &evidenceCfg
}

func evidenceLoopback(host string) bool {
	h := strings.ToLower(host)
	return h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "0.0.0.0" ||
		strings.HasSuffix(h, ".localhost")
}

// ---- JSON output (by hand: the file must not pull packages into net/http)

func evidenceQuote(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	const hex = "0123456789abcdef"
	for _, r := range s {
		switch {
		case r == '"':
			b.WriteString(`\"`)
		case r == '\\':
			b.WriteString(`\\`)
		case r == '\n':
			b.WriteString(`\n`)
		case r == '\r':
			b.WriteString(`\r`)
		case r == '\t':
			b.WriteString(`\t`)
		case r < 0x20:
			b.WriteString(`\u00`)
			b.WriteByte(hex[r>>4])
			b.WriteByte(hex[r&0xf])
		case r == 0x2028:
			b.WriteString(`\u2028`)
		case r == 0x2029:
			b.WriteString(`\u2029`)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func evidenceNum(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

func evidenceRound3(f float64) float64 { return float64(int64(f*1000+0.5)) / 1000 }

// evidenceText cuts b at the limit and replaces invalid UTF-8 with U+FFFD, one per
// bad byte, so the string that is recorded (and hashed) is what the collector reads.
func evidenceText(b []byte) string {
	if len(b) > evidenceLimit {
		b = b[:evidenceLimit]
	}
	var sb strings.Builder
	sb.Grow(len(b))
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		if r == utf8.RuneError && size == 1 {
			sb.WriteRune(utf8.RuneError)
		} else {
			sb.Write(b[:size])
		}
		b = b[size:]
	}
	return sb.String()
}

// FNV-1a over the UTF-16 code units of text (the Node hook's `fnv`).
func evidenceHash(text string) string {
	h := uint32(0x811c9dc5)
	mix := func(u uint32) {
		h ^= u
		h *= 0x01000193
	}
	for _, r := range text {
		if r >= 0x10000 {
			r -= 0x10000
			mix(0xd800 + uint32(r>>10))
			mix(0xdc00 + uint32(r&0x3ff))
		} else {
			mix(uint32(r))
		}
	}
	s := strconv.FormatUint(uint64(h), 16)
	return strings.Repeat("0", 8-len(s)) + s
}

func evidenceCut(s string, n int) string {
	if len(s) <= n {
		return s
	}
	s = s[:n]
	for !utf8.ValidString(s) && len(s) > 0 {
		s = s[:len(s)-1]
	}
	return s
}

func evidenceAppend(name, line string) {
	cfg := evidenceConf()
	if !cfg.ok {
		return
	}
	evidenceDir.Do(func() { os.MkdirAll(cfg.raw, 0o755) })
	f, err := os.OpenFile(cfg.raw+string(os.PathSeparator)+name, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	f.Write([]byte(line + "\n"))
	f.Close()
}

func evidenceNote(where string, p any) {
	defer func() { recover() }()
	cfg := evidenceConf()
	name := "failures.ndjson"
	if cfg.perfRun != "" {
		name = "perf-failures-" + cfg.perfRun + ".ndjson"
	}
	reason := "panic"
	switch v := p.(type) {
	case error:
		reason = v.Error()
	case string:
		reason = v
	}
	evidenceAppend(name, `{"where":`+evidenceQuote(where)+`,"reason":`+evidenceQuote(evidenceCut(reason, 400))+`}`)
}

// ---- one captured call

type evidenceCall struct {
	mu          sync.Mutex
	cfg         *evidenceConfig
	t0          time.Time
	method      string
	target      string
	hadAuth     bool
	contentType string
	reqBuf      []byte
	reqSeen     bool
	reqTrunc    bool
	status      int
	headers     string // JSON object of the kept response headers
	queryCount  int64  // -1: not reported
	queryTimeMs int64  // -1: not reported
	respBuf     []byte
	respLen     int64
	done        bool
}

// RoundTrip implements RoundTripper. The toolchain's own method is renamed
// evidenceInnerRoundTrip by the runner's overlay.
func (t *Transport) RoundTrip(req *Request) (*Response, error) {
	return evidenceRoundTrip(t, req)
}

func evidenceRoundTrip(t *Transport, req *Request) (*Response, error) {
	call, out := evidenceStart(req)
	if call == nil {
		return t.evidenceInnerRoundTrip(req)
	}
	resp, err := t.evidenceInnerRoundTrip(out)
	if err != nil || resp == nil {
		return resp, err
	}
	if resp.Request == out && out != req {
		resp.Request = req
	}
	evidenceAttach(call, resp)
	return resp, err
}

func evidenceStart(req *Request) (call *evidenceCall, out *Request) {
	defer func() {
		if p := recover(); p != nil {
			evidenceNote("request", p)
			call, out = nil, nil
		}
	}()
	cfg := evidenceConf()
	if !cfg.ok || req == nil || req.URL == nil || !evidenceLoopback(req.URL.Hostname()) {
		return nil, nil
	}
	method := req.Method
	if method == "" {
		method = "GET"
	}
	call = &evidenceCall{
		cfg:         cfg,
		t0:          time.Now(),
		method:      strings.ToUpper(method),
		target:      evidenceCut(req.URL.RequestURI(), 2000),
		queryCount:  -1,
		queryTimeMs: -1,
	}
	if ct := req.Header.Get("Content-Type"); ct != "" {
		call.contentType = evidenceCut(ct, 200)
	}
	for k := range req.Header {
		if l := strings.ToLower(k); l == "authorization" || l == "cookie" {
			call.hadAuth = true
		}
	}
	out = req
	if req.Body != nil && req.Body != NoBody {
		if req.GetBody != nil {
			// A replayable body: read a copy, leave the request as it is.
			if rc, err := req.GetBody(); err == nil && rc != nil {
				buf, _ := io.ReadAll(io.LimitReader(rc, evidenceLimit+1))
				rc.Close()
				call.setReq(buf)
			}
		} else {
			c2 := new(Request)
			*c2 = *req
			c2.Body = &evidenceReqBody{rc: req.Body, call: call}
			out = c2
		}
	}
	return call, out
}

func (c *evidenceCall) setReq(p []byte) {
	if len(p) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reqSeen = true
	if room := evidenceLimit + 1 - len(c.reqBuf); room > 0 {
		if len(p) > room {
			p = p[:room]
		}
		c.reqBuf = append(c.reqBuf, p...)
	}
	if len(c.reqBuf) > evidenceLimit {
		c.reqTrunc = true
	}
}

type evidenceReqBody struct {
	rc   io.ReadCloser
	call *evidenceCall
}

func (b *evidenceReqBody) Read(p []byte) (n int, err error) {
	n, err = b.rc.Read(p)
	if n > 0 {
		func() {
			defer func() { recover() }()
			b.call.setReq(p[:n])
		}()
	}
	return n, err
}

func (b *evidenceReqBody) Close() error { return b.rc.Close() }

func evidenceHeader(h Header, name string) (string, bool) {
	v := h.Values(name)
	if len(v) != 1 {
		return "", false
	}
	return v[0], true
}

// App-reported query numbers, repetitions only: a plain non-negative integer of up
// to nine digits; the time up to three decimals, rounded. Anything else is ignored.
func evidenceDigits(s string, max int) bool {
	if len(s) == 0 || len(s) > max {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func evidenceAttach(c *evidenceCall, resp *Response) {
	defer func() {
		if p := recover(); p != nil {
			evidenceNote("response", p)
		}
	}()
	c.mu.Lock()
	c.status = resp.StatusCode
	var hb strings.Builder
	hb.WriteByte('{')
	first := true
	for _, k := range []string{"Content-Type", "Cache-Control", "Etag", "Vary", "Content-Length"} {
		vs := resp.Header[k]
		if len(vs) == 0 {
			continue
		}
		if !first {
			hb.WriteByte(',')
		}
		first = false
		hb.WriteString(evidenceQuote(strings.ToLower(k)) + ":" + evidenceQuote(evidenceText([]byte(evidenceCut(vs[0], 200)))))
	}
	hb.WriteByte('}')
	c.headers = hb.String()
	if c.cfg.perfRun != "" {
		if cnt, ok := evidenceHeader(resp.Header, "X-Evidence-Query-Count"); ok && evidenceDigits(cnt, 9) {
			n, _ := strconv.ParseInt(cnt, 10, 64)
			c.queryCount = n
			if t, ok := evidenceHeader(resp.Header, "X-Evidence-Query-Time-Ms"); ok {
				whole, frac, dot := strings.Cut(t, ".")
				if evidenceDigits(whole, 9) && (!dot || (evidenceDigits(frac, 3))) {
					if f, err := strconv.ParseFloat(t, 64); err == nil {
						c.queryTimeMs = int64(f + 0.5)
					}
				}
			}
		}
	}
	c.mu.Unlock()
	if resp.Body == nil || resp.Body == NoBody || resp.StatusCode == StatusSwitchingProtocols {
		c.finish()
		return
	}
	resp.Body = &evidenceRespBody{rc: resp.Body, call: c}
}

type evidenceRespBody struct {
	rc   io.ReadCloser
	call *evidenceCall
}

func (b *evidenceRespBody) Read(p []byte) (n int, err error) {
	n, err = b.rc.Read(p)
	if n > 0 || err != nil {
		func() {
			defer func() { recover() }()
			if n > 0 {
				b.call.addResp(p[:n])
			}
			if err != nil {
				b.call.finish()
			}
		}()
	}
	return n, err
}

func (b *evidenceRespBody) Close() error {
	err := b.rc.Close()
	func() {
		defer func() { recover() }()
		b.call.finish()
	}()
	return err
}

func (c *evidenceCall) addResp(p []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.respLen += int64(len(p))
	if room := evidenceLimit + 1 - len(c.respBuf); room > 0 {
		if len(p) > room {
			p = p[:room]
		}
		c.respBuf = append(c.respBuf, p...)
	}
}

// finish writes the record once, when the response body ends or is closed.
func (c *evidenceCall) finish() {
	c.mu.Lock()
	if c.done {
		c.mu.Unlock()
		return
	}
	c.done = true
	t1 := time.Now()
	// The transport's write loop may still be appending the request body (a server
	// that answers early), so everything the writers touch is copied under the lock.
	hasReq := c.reqSeen
	reqBytes := append([]byte(nil), c.reqBuf...)
	reqTrunc := c.reqTrunc
	respBuf, respLen := c.respBuf, c.respLen
	c.mu.Unlock()
	defer func() {
		if p := recover(); p != nil {
			evidenceNote("write", p)
		}
	}()
	dur := evidenceRound3(float64(t1.Sub(c.t0).Nanoseconds()) / 1e6)
	startMs := float64(c.t0.UnixNano()) / 1e6
	timing := `"durationMs":` + evidenceNum(dur) +
		`,"start":` + evidenceNum(evidenceRound3(startMs)) +
		`,"end":` + evidenceNum(evidenceRound3(startMs+dur))
	cfg := c.cfg
	seq := evidenceSeq.Add(1) - 1
	var reqText string
	if hasReq {
		reqText = evidenceText(reqBytes)
	}
	pid := strconv.Itoa(os.Getpid())
	var b strings.Builder
	if cfg.perfRun != "" {
		b.WriteString(`{"testFile":` + evidenceQuote(cfg.testFile) +
			`,"seq":` + strconv.FormatInt(seq, 10) +
			`,"method":` + evidenceQuote(c.method) +
			`,"target":` + evidenceQuote(c.target) +
			`,"bodyHash":`)
		if hasReq {
			b.WriteString(`"` + evidenceHash(reqText) + `"`)
		} else {
			b.WriteString("null")
		}
		b.WriteString(`,"status":` + strconv.Itoa(c.status))
		if c.queryCount >= 0 {
			b.WriteString(`,"appQueryCount":` + strconv.FormatInt(c.queryCount, 10))
			if c.queryTimeMs >= 0 {
				b.WriteString(`,"appQueryTimeMs":` + strconv.FormatInt(c.queryTimeMs, 10))
			} else {
				b.WriteString(`,"appQueryTimeMs":null`)
			}
		}
		b.WriteString("," + timing + "}")
		evidenceAppend("perf-http-"+cfg.perfRun+"-"+pid+".ndjson", b.String())
		return
	}
	b.WriteString(`{"kind":"request-response","testFile":` + evidenceQuote(cfg.testFile) +
		`,"seq":` + strconv.FormatInt(seq, 10) +
		`,"method":` + evidenceQuote(c.method) +
		`,"target":` + evidenceQuote(c.target) +
		`,"hadAuth":` + strconv.FormatBool(c.hadAuth) +
		`,"requestContentType":`)
	if c.contentType != "" {
		b.WriteString(evidenceQuote(evidenceText([]byte(c.contentType))))
	} else {
		b.WriteString("null")
	}
	b.WriteString(`,"requestBody":`)
	if hasReq {
		b.WriteString(evidenceQuote(reqText))
	} else {
		b.WriteString("null")
	}
	b.WriteString(`,"status":` + strconv.Itoa(c.status) + `,"responseHeaders":` + c.headers + `,"responseBody":`)
	if respLen > 0 {
		b.WriteString(evidenceQuote(evidenceText(respBuf)))
	} else {
		b.WriteString("null")
	}
	b.WriteString(`,"responseBytes":` + strconv.FormatInt(respLen, 10) +
		`,"truncated":` + strconv.FormatBool(len(respBuf) > evidenceLimit || reqTrunc) +
		"," + timing + "}")
	evidenceAppend("http-"+pid+".ndjson", b.String())
}
