# frozen_string_literal: true

# Records outgoing HTTP calls to loopback services made by Ruby tests through
# Net::HTTP (which Net::HTTP.get/post, Faraday's net_http adapter, HTTParty and
# RestClient all use), for backend evidence. The Ruby counterpart of
# runner/hooks/node-http.cjs: same record formats, same rules (docs/evidence-performance-plan.md
# sections 4, 5 and 17). Loaded with RUBYOPT=-rgitapprove_evidence_http, its directory on RUBYLIB. It never raises into the
# test: a failure inside the hook is written to failures.ndjson (perf-failures-<run>.ndjson
# in a repetition) and the call proceeds unchanged. Credentials are never recorded:
# only whether an Authorization or Cookie header was present.
#
#  - Phase 1: raw/http-<pid>.ndjson, kind "request-response", with the (<= 64 KiB)
#    request and response bodies.
#  - Timing-only repetition (EVIDENCE_PERF_RUN set): raw/perf-http-<run>-<pid>.ndjson
#    with a body hash and the status, plus appQueryCount/appQueryTimeMs from the
#    X-Evidence-Query-Count / X-Evidence-Query-Time-Ms response headers (strictly parsed).
#
# Not captured: in-process calls (Rack::Test, ActionDispatch::IntegrationTest: no
# socket, no Net::HTTP), and requests whose body is a stream (Net::HTTP form data,
# body_stream): those are recorded without a request body.
#
# Declared host stubs (lib/evidence/authoring/stubs.ts): EVIDENCE_STUB_HOSTS maps outbound
# hosts to loopback ports. A Net::HTTP call to one of those hosts (http or https, so
# Faraday's net_http adapter, HTTParty and RestClient too) goes to plain HTTP on 127.0.0.1
# at that port instead, where the capture script serves a fake, keeping the Host header, as
# in the Node hook. Each redirected call is written to stubs-<pid>.ndjson in phase 1. A call
# to a host outside loopback that fails, redirected or not, is written to
# egress-<pid>.ndjson in phase 1 (host, port, method, path without the query, the error),
# so the authoring agent is told what its run could not reach; the call itself is unchanged.
# A client that bypasses Net::HTTP (a raw socket, a native extension) is not redirected.
#
# This file requires nothing. Bundler refuses a Gemfile whose gems conflict with a
# default gem (json, uri, net-http, ...) that was already activated before it ran, and
# this file is loaded before Bundler. Net::HTTP is therefore patched once the
# application's own `require "net/http"` has loaded it (a Kernel#require wrapper),
# and the JSON written here is built by hand.

module GitApproveEvidence
  DIR = ENV["EVIDENCE_ARTIFACT_DIR"]
  TEST_FILE = ENV["EVIDENCE_TEST_FILE"] || "unknown"
  PERF_RUN = ENV["EVIDENCE_PERF_RUN"] || ""
  LIMIT = 64 * 1024
  KEEP = %w[content-type cache-control etag vary content-length].freeze
  # Wall clock epoch ms at monotonic 0, so start/end are epoch ms like node's timeOrigin + now().
  ORIGIN = (Time.now.to_f * 1000.0) - (Process.clock_gettime(Process::CLOCK_MONOTONIC) * 1000.0)
  MUTEX = Mutex.new
  @seq = 0
  @installed = false
  # Caps on stub-hit and blocked-call records. Set here, on the module the methods below run
  # on: an instance variable set inside `class << self` belongs to the singleton class, so
  # the methods would read nil.
  @stub_count = 0
  @blocked_count = 0

  class << self
    attr_reader :installed

    def enabled?
      !DIR.nil? && !DIR.empty?
    end

    def raw_dir
      File.join(DIR, "raw")
    end

    def now_ms
      Process.clock_gettime(Process::CLOCK_MONOTONIC) * 1000.0
    end

    def round3(num)
      (num * 1000).round / 1000.0
    end

    def failures_name
      PERF_RUN.empty? ? "failures.ndjson" : "perf-failures-#{PERF_RUN}.ndjson"
    end

    # ---- JSON, by hand (see the header)
    def jstr(str)
      out = +'"'
      str.each_char do |ch|
        out << case ch
               when '"' then '\\"'
               when "\\" then "\\\\"
               when "\n" then "\\n"
               when "\r" then "\\r"
               when "\t" then "\\t"
               else
                 ch.ord < 0x20 ? format("\\u%04x", ch.ord) : ch
               end
      end
      out << '"'
    end

    def jval(val)
      case val
      when nil then "null"
      when true then "true"
      when false then "false"
      when Integer then val.to_s
      when Float then val.finite? ? format("%.3f", val).sub(/\.?0+\z/, "") : "null"
      when String then jstr(val)
      when Hash then "{" + val.map { |k, v| "#{jstr(k.to_s)}:#{jval(v)}" }.join(",") + "}"
      when Array then "[" + val.map { |v| jval(v) }.join(",") + "]"
      else jstr(val.to_s)
      end
    end

    def ensure_raw
      Dir.mkdir(raw_dir) unless Dir.exist?(raw_dir)
    rescue SystemCallError
      nil
    end

    def append(name, line)
      ensure_raw
      File.open(File.join(raw_dir, name), File::WRONLY | File::APPEND | File::CREAT, 0o644) do |f|
        f.write(line + "\n")
      end
    end


    # An error's message can carry the whole URL it failed on (userinfo, query,
    # fragment: a token in any of them). Records keep the stable class and a
    # sanitized message: URLs lose userinfo, query and fragment, a bare
    # query/fragment and a credential assignment are dropped/redacted. Applied
    # centrally where records are written (blocked, note).
    def sanitize_error_text(text)
      s = text.to_s.dup
      s = s.gsub(%r{\b([a-z][a-z0-9+.-]*:)?//([^\s"'<>()\[\]{}]+)}i) do
        scheme = Regexp.last_match(1).to_s
        rest = Regexp.last_match(2)
        trail = rest[/[.,;:]+\z/].to_s
        rest = rest[0, rest.length - trail.length] unless trail.empty?
        authority, sep, path = rest.partition("/")
        host = authority.split("@").last.to_s.split(/[?#]/).first.to_s
        path = sep.empty? ? "" : path.split(/[?#]/).first.to_s
        "#{scheme}//#{host}#{sep}#{path}#{trail}"
      end
      s = s.gsub(%r{[^\s/@:"']+:[^\s/@:"']+@}, "")
      s = s.gsub(/\?[^\s"'<>()\[\]{}]+/, "")
      s = s.gsub(/#[^\s"'<>()\[\]{}]*=[^\s"'<>()\[\]{}]*/, "")
      s = s.gsub(/\b(bearer|basic)\s+[^\s,;]+/i, '\1 <redacted>')
      s.gsub(/\b(access[_-]?token|api[_-]?key|auth|authorization|cookie|credential|password|passwd|private[_-]?key|secret|session|token)(\s*[:=]\s*)[^\s,;&]+/i,
             '\1\2<redacted>')
    rescue StandardError
      "failed"
    end

    def error_text(err)
      "#{err.class}: #{sanitize_error_text(err.message)}"
    rescue StandardError
      "failed"
    end

    def note(where, err)
      reason = sanitize_error_text(err.respond_to?(:message) ? err.message : err)[0, 400]
      append(failures_name, jval({ "where" => where, "reason" => reason }))
    rescue StandardError
      nil
    end

    # ---- text helpers
    # Valid UTF-8 text from whatever the body held; invalid bytes become U+FFFD (as
    # Buffer#toString("utf8") does in node). Only the first LIMIT bytes are kept.
    def text_of(body, real_total = nil)
      return [nil, false, 0] if body.nil?

      bytes = body.to_s
      total = real_total || bytes.bytesize
      bytes = bytes.byteslice(0, LIMIT)
      enc = bytes.encoding
      text = if enc == Encoding::UTF_8 || enc == Encoding::ASCII_8BIT || enc == Encoding::US_ASCII
               bytes.dup.force_encoding(Encoding::UTF_8).scrub("�")
             else
               bytes.encode(Encoding::UTF_8, invalid: :replace, undef: :replace, replace: "�")
             end
      [text, total > LIMIT, total]
    end

    # FNV-1a over the UTF-16 code units, the same hash node-http.cjs and the collector compute.
    def fnv(text)
      hash = 0x811c9dc5
      text.encode(Encoding::UTF_16LE).unpack("v*").each do |unit|
        hash ^= unit
        hash = (hash * 0x01000193) & 0xffffffff
      end
      format("%08x", hash)
    end

    def loopback?(host)
      h = host.to_s.sub(/\A\[/, "").sub(/\]\z/, "").downcase
      h = h.sub(/%.*\z/, "")
      return true if h == "localhost" || h.end_with?(".localhost") || h == "0.0.0.0"
      return true if h.match?(/\A127(?:\.\d{1,3}){3}\z/)
      return true if h.match?(/\A(?:0{0,4}:){1,7}0{0,3}1\z/)
      mapped = h.match(/\A(?:0{0,4}:){1,6}ffff:(\d{1,3}(?:\.\d{1,3}){3})\z/)
      return mapped[1].start_with?("127.") unless mapped.nil?
      h.match?(/\A(?:0{0,4}:){1,6}ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\z/)
    end

    def kept_headers(res)
      out = {}
      KEEP.each do |name|
        first = res.get_fields(name)&.first
        out[name] = first.to_s[0, 200] unless first.nil?
      end
      out
    end

    def auth?(req)
      req.each_header do |k, _v|
        lower = k.to_s.downcase
        return true if lower == "authorization" || lower == "cookie"
      end
      false
    end

    # Query numbers the application reports (repetitions only). A header that is not a plain
    # non-negative integer, or that was sent twice, reads as not reported.
    def app_query(res)
      return nil if PERF_RUN.empty?

      count = res.get_fields("x-evidence-query-count")
      return nil unless count.is_a?(Array) && count.length == 1 && count[0] =~ /\A\d{1,9}\z/

      time = res.get_fields("x-evidence-query-time-ms")
      ok = time.is_a?(Array) && time.length == 1 && time[0] =~ /\A\d{1,9}(\.\d{1,3})?\z/
      { "count" => count[0].to_i, "timeMs" => ok ? time[0].to_f.round : nil }
    rescue StandardError
      nil
    end

    # Declared hosts, parsed by hand (this file requires nothing, not even json).
    STUB_HOSTS = begin
      hosts = {}
      (ENV["EVIDENCE_STUB_HOSTS"] || "").scan(/"([a-z0-9.-]{1,253})"\s*:\s*(\d{4,5})/i) do |host, port|
        hosts[host.downcase.sub(/\.+\z/, "")] = port.to_i if port.to_i.between?(1024, 65_535)
      end
      hosts
    rescue StandardError
      {}
    end
    STUB_FILES = begin
      (ENV["EVIDENCE_STUB_FILES"] || "").scan(/"([^"\\]{1,500})"/).flatten.first(20)
    rescue StandardError
      []
    end
    def stub_port(host)
      return nil if STUB_HOSTS.empty?

      STUB_HOSTS[host.to_s.downcase.sub(/\.+\z/, "")]
    end

    def stub_hit(host, scheme, method, path)
      return unless PERF_RUN.empty? && enabled?

      MUTEX.synchronize do
        return if @stub_count >= 1000

        @stub_count += 1
      end
      append("stubs-#{Process.pid}.ndjson", jval({
        "kind" => "host", "files" => STUB_FILES, "pattern" => host, "hits" => 1,
        "urls" => ["#{method.to_s.upcase[0, 16]} #{scheme}://#{host}#{path.to_s.split("?").first.to_s[0, 250]}"]
      }))
    rescue StandardError => e
      note("stub-hosts", e)
    end

    def blocked(host, port, scheme, method, path, error)
      return unless PERF_RUN.empty? && enabled?
      return if loopback?(host)

      MUTEX.synchronize do
        return if @blocked_count >= 500

        @blocked_count += 1
      end
      append("egress-#{Process.pid}.ndjson", jval({
        "source" => "ruby", "process" => process_label, "host" => host.to_s.downcase[0, 253],
        "port" => (port || (scheme == "https" ? 443 : 80)).to_i, "protocol" => scheme,
        "method" => method.to_s.upcase[0, 16], "path" => path.to_s.split("?").first.to_s[0, 300],
        "error" => sanitize_error_text(error)[0, 200], "testFile" => TEST_FILE
      }))
    rescue StandardError => e
      note("egress", e)
    end

    def process_label
      argv = ARGV.map(&:to_s)
      if TEST_FILE != "unknown" && (argv.any? { |a| a.end_with?(TEST_FILE) } || argv.join(" ").match?(/rspec|minitest|rails/))
        return "capture script"
      end

      first = $PROGRAM_NAME.to_s
      shown = File.basename(first)
      "app server (ruby #{shown.empty? ? "?" : shown})"[0, 120]
    rescue StandardError
      "a Ruby process"
    end

    def next_seq
      MUTEX.synchronize do
        n = @seq
        @seq += 1
        n
      end
    end

    def record(req, body_arg, res, t0, t1, tee_text)
      timing = { "durationMs" => round3(t1 - t0), "start" => round3(ORIGIN + t0), "end" => round3(ORIGIN + t1) }
      req_body = body_arg.nil? ? req.body : body_arg
      req_body = nil unless req_body.is_a?(String)
      req_text, req_cut, req_len = text_of(req_body)
      resp_text, resp_cut, resp_len =
        if tee_text
          text_of(tee_text[0], tee_text[1])
        else
          body = res.instance_variable_get(:@body)
          text_of(body.is_a?(String) ? body : nil)
        end
      seq = next_seq
      query = app_query(res)
      path = req.path.to_s[0, 2000]
      if PERF_RUN.empty?
        content_type = req["content-type"]
        rec = {
          "kind" => "request-response", "testFile" => TEST_FILE, "seq" => seq,
          "method" => req.method.to_s.upcase, "target" => path,
          "hadAuth" => auth?(req),
          "requestContentType" => content_type ? content_type.to_s[0, 200] : nil,
          "requestBody" => req_len.positive? ? req_text : nil,
          "status" => res.code.to_i,
          "responseHeaders" => kept_headers(res),
          "responseBody" => resp_len.positive? ? resp_text : nil,
          "responseBytes" => resp_len,
          "truncated" => req_cut || resp_cut
        }.merge(timing)
        append("http-#{Process.pid}.ndjson", jval(rec))
      else
        rec = {
          "testFile" => TEST_FILE, "seq" => seq, "method" => req.method.to_s.upcase, "target" => path,
          "bodyHash" => req_len.positive? ? fnv(req_text) : nil,
          "status" => res.code.to_i
        }
        rec["appQueryCount"] = query["count"] if query
        rec["appQueryTimeMs"] = query["timeMs"] if query
        append("perf-http-#{PERF_RUN}-#{Process.pid}.ndjson", jval(rec.merge(timing)))
      end
    end

    # A response whose body the caller reads in a block: what it reads is copied (up to the
    # limit) as it passes; what the caller sees does not change.
    def tap_response(res)
      res.instance_variable_set(:@__evidence_tee, +"".b)
      res.instance_variable_set(:@__evidence_tee_len, 0)
      res.extend(ResponseTee)
    rescue StandardError => e
      note("response", e)
    end

    def tee(res, chunk)
      buf = res.instance_variable_get(:@__evidence_tee)
      return unless buf

      len = res.instance_variable_get(:@__evidence_tee_len) + chunk.bytesize
      res.instance_variable_set(:@__evidence_tee_len, len)
      buf << chunk.b.byteslice(0, LIMIT - buf.bytesize) if buf.bytesize < LIMIT
    rescue StandardError => e
      note("response", e)
    end

    def tee_text(res)
      buf = res.instance_variable_get(:@__evidence_tee)
      return nil unless buf && res.instance_variable_get(:@__evidence_tee_len).positive?

      # The copy holds at most LIMIT bytes; the real length decides `truncated` and responseBytes.
      [buf, res.instance_variable_get(:@__evidence_tee_len)]
    end

    def install
      return if @installed || !defined?(::Net::HTTP)

      @installed = true
      ::Net::HTTP.prepend(HttpHook)
    rescue StandardError => e
      note("install", e)
    end
  end

  module ResponseTee
    def read_body(dest = nil, &block)
      return super unless block

      wrapped = proc do |chunk|
        GitApproveEvidence.tee(self, chunk)
        block.call(chunk)
      end
      super(dest, &wrapped)
    end
  end

  module HttpHook
    def request(req, body = nil, &block)
      return super unless GitApproveEvidence.enabled?

      t0 = GitApproveEvidence.now_ms
      unless started?
        # A declared host is rewritten before Net::HTTP connects (and before it decides on
        # TLS or a proxy), so the connection goes to the script's fake on loopback.
        stub = instance_variable_get(:@__evidence_stub)
        begin
          fake_port = GitApproveEvidence.stub_port(address)
          if fake_port && !GitApproveEvidence.loopback?(address)
            stub = __evidence_rewrite(fake_port)
            req["host"] = stub[0] unless req["host"]
            Thread.current[:gitapprove_evidence_stub] = stub
            GitApproveEvidence.stub_hit(stub[0], stub[1], req.method, req.path)
          elsif stub
            # The connection was rewritten by an earlier request on this object.
            req["host"] = stub[0] unless req["host"]
            Thread.current[:gitapprove_evidence_stub] = stub
            GitApproveEvidence.stub_hit(stub[0], stub[1], req.method, req.path)
          end
        rescue StandardError => e
          GitApproveEvidence.note("stub-hosts", e)
        end
        # Net::HTTP connects and calls #request again: that call records, with this start time.
        begin
          Thread.current[:gitapprove_evidence_t0] = t0
          return super
        rescue StandardError => e
          if stub
            GitApproveEvidence.blocked(stub[0], stub[1] == "https" ? 443 : 80, stub[1],
                                        req.method, req.path, GitApproveEvidence.error_text(e))
          elsif !GitApproveEvidence.loopback?(address)
            GitApproveEvidence.blocked(address, self.port, use_ssl? ? "https" : "http",
                                        req.method, req.path, GitApproveEvidence.error_text(e))
          end
          raise
        ensure
          Thread.current[:gitapprove_evidence_t0] = nil
          Thread.current[:gitapprove_evidence_stub] = nil if stub
        end
      end
      t0 = Thread.current[:gitapprove_evidence_t0] || t0
      stub = Thread.current[:gitapprove_evidence_stub] || instance_variable_get(:@__evidence_stub)
      if stub && Thread.current[:gitapprove_evidence_t0].nil?
        # A request on an already-started, already-rewritten connection.
        req["host"] = stub[0] unless req["host"]
        GitApproveEvidence.stub_hit(stub[0], stub[1], req.method, req.path)
        if instance_variable_get(:@__evidence_pending)
          # Started for a declared host (#connect below): connect to the fake now, so a dead
          # fake is recorded with this request's method and path.
          instance_variable_set(:@__evidence_pending, false)
          begin
            connect
          rescue StandardError => e
            instance_variable_set(:@started, false)
            GitApproveEvidence.blocked(stub[0], stub[1] == "https" ? 443 : 80, stub[1],
                                        req.method, req.path, GitApproveEvidence.error_text(e))
            raise
          end
        end
      end
      watched = stub.nil? && GitApproveEvidence.loopback?(address)
      blk = block
      if watched && block
        blk = proc do |res|
          GitApproveEvidence.tap_response(res)
          block.call(res)
        end
      end
      begin
        res = super(req, body, &blk)
      rescue StandardError => e
        # The outer (not-started) call records a failure; this inner one only re-raises, so
        # a failure is recorded once. A request on an already-started connection has no
        # outer call: record it here.
        if Thread.current[:gitapprove_evidence_t0].nil?
          if stub
            GitApproveEvidence.blocked(stub[0], stub[1] == "https" ? 443 : 80, stub[1],
                                        req.method, req.path, GitApproveEvidence.error_text(e))
          elsif !GitApproveEvidence.loopback?(address)
            GitApproveEvidence.blocked(address, self.port, use_ssl? ? "https" : "http",
                                        req.method, req.path, GitApproveEvidence.error_text(e))
          end
        end
        raise
      end
      if watched
        begin
          t1 = GitApproveEvidence.now_ms
          tee = block ? GitApproveEvidence.tee_text(res) : nil
          GitApproveEvidence.record(req, body, res, t0, t1, tee)
        rescue StandardError => e
          GitApproveEvidence.note("response", e)
        end
      elsif stub.nil? && !GitApproveEvidence.loopback?(address) && res.code.to_i == 403 &&
            res["x-egress"].to_s.downcase == "denied"
        GitApproveEvidence.blocked(address, self.port, use_ssl? ? "https" : "http", req.method,
                                    req.path,
                                    "refused by the sandbox (#{res["x-egress-reason"].to_s[0, 80]})")
      end
      res
    end

    private

    # Net::HTTP.start, get_response and the like connect before the first #request, so a declared
    # host is also rewritten here. The connection to the fake waits for that first request
    # (above), which knows the method and path the stub-hit and blocked records name.
    def connect
      if GitApproveEvidence.enabled? && !instance_variable_get(:@__evidence_stub)
        begin
          fake_port = GitApproveEvidence.stub_port(address)
          if fake_port && !GitApproveEvidence.loopback?(address)
            __evidence_rewrite(fake_port)
            instance_variable_set(:@__evidence_pending, true)
            return
          end
        rescue StandardError => e
          GitApproveEvidence.note("stub-hosts", e)
        end
      end
      super
    end

    # Points this connection at the declared host's fake on loopback, before Net::HTTP decides on
    # TLS or a proxy. Returns [host, scheme, fake port].
    def __evidence_rewrite(fake_port)
      stub = [address.to_s.downcase, use_ssl? ? "https" : "http", fake_port]
      instance_variable_set(:@__evidence_stub, stub)
      instance_variable_set(:@address, "127.0.0.1")
      instance_variable_set(:@port, fake_port)
      instance_variable_set(:@use_ssl, false)
      instance_variable_set(:@proxy_address, nil)
      instance_variable_set(:@proxy_port, nil)
      instance_variable_set(:@proxy_from_env, false)
      stub
    end
  end

  # Whether the runner asked for per-test results (runner/src/lang/ruby.ts sets the variable, and
  # RUBYLIB holds runner/hooks/ruby/plugin, for a Minitest file).
  def self.minitest_results?
    path = ENV["EVIDENCE_MINITEST_RESULTS"]
    !path.nil? && !path.empty?
  end

  # Minitest 6 no longer loads plugins itself (plugin loading is opt-in), so the evidence plugin
  # (minitest/evidence_plugin.rb on RUBYLIB) would never register. Load that one plugin by name,
  # once, right after the first require of a minitest file. Minitest 5 still autoloads every
  # plugin when it runs, so it is left alone there: loading them early as well would register
  # each plugin twice (and record every result twice). Not Minitest.load_plugins on 6 either:
  # that would also load every other plugin on the load path, which the project did not opt in to.
  def self.load_minitest_plugins
    return if @minitest_plugins_loaded
    return unless defined?(::Minitest::AbstractReporter) && defined?(::Minitest::VERSION)

    @minitest_plugins_loaded = true
    return if ::Minitest::VERSION.to_s.split(".").first.to_i < 6
    return unless ::Minitest.respond_to?(:load) && ::Minitest.respond_to?(:extensions)
    return if ::Minitest.extensions.map(&:to_s).include?("evidence")

    ::Minitest.load(:evidence)
  rescue StandardError, LoadError => e
    note("minitest-plugin", e)
  end

  # Net::HTTP may already be loaded (the test process loaded it before this file did): patch now.
  # Otherwise patch right after the first `require "net/http"` (or net/https) completes.
  def self.after_require(path, loaded)
    install if loaded && !installed && path.to_s.start_with?("net/http")
    load_minitest_plugins if loaded && minitest_results? && path.to_s.start_with?("minitest")
  end

  # Wraps Kernel#require (private on every object) and Kernel.require (public on Kernel itself) by
  # aliasing, the way RubyGems and Ruby 4's bundled_gems.rb wrap it, not with Module#prepend:
  # bundled_gems.rb (under `bundle exec`) aliases whatever `require` is at that point, and calling
  # an alias of a prepended method's `super` raises NoMethodError, so `bundle exec rspec` failed to
  # load at all on Ruby 4.
  def self.watch_requires
    [::Kernel.singleton_class, ::Kernel].each do |k|
      next if k.method_defined?(:gitapprove_evidence_require, false) ||
              k.private_method_defined?(:gitapprove_evidence_require, false)

      k.send(:alias_method, :gitapprove_evidence_require, :require)
      k.send(:define_method, :require) do |path|
        loaded = gitapprove_evidence_require(path)
        GitApproveEvidence.after_require(path, loaded)
        loaded
      end
      k.send(:private, :require, :gitapprove_evidence_require) if k.equal?(::Kernel)
    end
  end
end

if GitApproveEvidence.enabled?
  begin
    GitApproveEvidence.install if defined?(::Net::HTTP)
    if !defined?(::Net::HTTP) || GitApproveEvidence.minitest_results?
      GitApproveEvidence.watch_requires
    end
  rescue StandardError => e
    GitApproveEvidence.note("load", e)
  end
end
