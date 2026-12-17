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

    def note(where, err)
      reason = (err.respond_to?(:message) ? err.message : err).to_s[0, 400]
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
        # Net::HTTP connects and calls #request again: that call records, with this start time.
        begin
          Thread.current[:gitapprove_evidence_t0] = t0
          return super
        ensure
          Thread.current[:gitapprove_evidence_t0] = nil
        end
      end
      t0 = Thread.current[:gitapprove_evidence_t0] || t0
      watched = GitApproveEvidence.loopback?(address)
      blk = block
      if watched && block
        blk = proc do |res|
          GitApproveEvidence.tap_response(res)
          block.call(res)
        end
      end
      res = super(req, body, &blk)
      if watched
        begin
          t1 = GitApproveEvidence.now_ms
          tee = block ? GitApproveEvidence.tee_text(res) : nil
          GitApproveEvidence.record(req, body, res, t0, t1, tee)
        rescue StandardError => e
          GitApproveEvidence.note("response", e)
        end
      end
      res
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
