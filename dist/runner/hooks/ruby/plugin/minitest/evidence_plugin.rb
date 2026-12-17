# frozen_string_literal: true

# A Minitest plugin (the runner puts this directory on RUBYLIB; Minitest 5's
# Minitest.load_plugins finds every minitest/*_plugin.rb on the load path, and on Minitest 6,
# where plugins are opt-in, runner/hooks/ruby/gitapprove_evidence_http.rb loads it with Minitest.load) that appends one JSON line per test
# result to the file named by EVIDENCE_MINITEST_RESULTS. The runner turns the lines into
# JUnit XML (runner/src/lang/ruby.ts). Appending as the tests finish keeps the results of
# a run that crashes part way. Without the variable it does nothing, and it never raises
# into the test run.

require "json"

module Minitest
  class GitApproveEvidenceReporter < AbstractReporter
    def initialize(path)
      super()
      @path = path
    end

    def record(result)
      status, message, output = classify(result)
      line = {
        "class" => result.klass.to_s, "name" => result.name.to_s, "time" => result.time.to_f,
        "status" => status, "message" => message, "output" => output
      }
      File.open(@path, File::WRONLY | File::APPEND | File::CREAT, 0o644) { |f| f.write(JSON.generate(line) + "\n") }
    rescue StandardError
      nil
    end

    private

    def classify(result)
      return ["passed", nil, nil] if result.passed?
      return ["skipped", clip(result.failure.message), nil] if result.skipped?

      failure = result.failure
      status = failure.is_a?(Minitest::UnexpectedError) ? "error" : "failed"
      [status, clip(first_line(failure.message), 480), clip(detail(failure), 4000)]
    end

    def first_line(text)
      text.to_s.lines.first(2).map(&:strip).join(" ")
    end

    def detail(failure)
      text = failure.respond_to?(:error) ? "#{failure.error.class}: #{failure.error.message}" : failure.message.to_s
      trace = Minitest.filter_backtrace(failure.backtrace.to_a).first(8).join("\n")
      "#{text}\n#{trace}"
    end

    def clip(text, max = 480)
      text.to_s.encode("UTF-8", invalid: :replace, undef: :replace, replace: "�")[0, max]
    end
  end

  def self.plugin_evidence_init(_options)
    path = ENV["EVIDENCE_MINITEST_RESULTS"]
    return if path.nil? || path.empty?

    # One reporter per run even if the plugin was registered twice (each would write every line).
    return if reporter.reporters.any? { |r| r.is_a?(GitApproveEvidenceReporter) }

    reporter << GitApproveEvidenceReporter.new(path)
  rescue StandardError
    nil
  end
end
