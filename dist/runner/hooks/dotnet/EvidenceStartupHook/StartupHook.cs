// Loaded with DOTNET_STARTUP_HOOKS=<this assembly> by the evidence runner
// (runner/src/lang/dotnet.ts), into every .NET process the test run starts: the
// dotnet CLI, MSBuild nodes and the test host. It makes HttpClient (and every
// handler that uses the default proxy) send plain-HTTP calls to loopback hosts
// through the runner's recording proxy, whose port is in
// EVIDENCE_DOTNET_PROXY_PORT (runner/src/lang/recording-proxy.ts). HTTP_PROXY
// cannot do this: .NET never proxies loopback addresses through the environment
// proxy. Everything else (other hosts, https) goes to the previous default proxy,
// so behaviour is unchanged. In-memory clients (TestServer, WebApplicationFactory)
// do not use sockets and are not seen. Nothing here may break the program: any
// failure leaves it unchanged.
//
// Declared host stubs (lib/evidence/authoring/stubs.ts): EVIDENCE_STUB_HOSTS names
// outbound hosts the capture script fakes on loopback. A plain-http call to one of
// those hosts also goes through the recording proxy, which forwards it to the fake.
// An https call to a declared host is left alone: it cannot be downgraded to the
// fake's plain HTTP through a proxy, so it fails without network and the agent is
// told to point the app at the fake through its setting.
//
// Diagnosis: with EVIDENCE_DOTNET_HOOK_DEBUG=1 each process appends to
// $EVIDENCE_ARTIFACT_DIR/raw/dotnet-hook-<pid>.log: Initialize (process, proxy port,
// previous proxy type) and every GetProxy / IsBypassed decision.
//
// The type must be named StartupHook, without a namespace, with a static
// Initialize(): the documented startup hook contract.
using System;
using System.Collections.Generic;
using System.Net;
using System.IO;
using System.Net.Http;
using System.Text.RegularExpressions;

internal class StartupHook
{
    public static void Initialize()
    {
        try
        {
            string raw = Environment.GetEnvironmentVariable("EVIDENCE_DOTNET_PROXY_PORT");
            int port;
            if (string.IsNullOrEmpty(raw) || !int.TryParse(raw, out port) || port < 1 || port > 65535)
            {
                HookLog.Write("Initialize: no usable EVIDENCE_DOTNET_PROXY_PORT (" + (raw ?? "unset") + "), nothing installed");
                return;
            }
            IWebProxy previous = HttpClient.DefaultProxy;
            HttpClient.DefaultProxy = new LoopbackRecordingProxy(new Uri("http://127.0.0.1:" + port), previous);
            HookLog.Write("Initialize: process=" + HookLog.ProcessName() + " proxyPort=" + port
                + " previousProxy=" + (previous == null ? "null" : previous.GetType().FullName)
                + " runtime=" + System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription);
        }
        catch (Exception e)
        {
            HookLog.Write("Initialize failed: " + e);
        }
    }
}

// The debug log. Never throws; does nothing unless EVIDENCE_DOTNET_HOOK_DEBUG=1.
internal static class HookLog
{
    private static readonly bool Enabled = Environment.GetEnvironmentVariable("EVIDENCE_DOTNET_HOOK_DEBUG") == "1";
    private static readonly object Gate = new object();

    public static string ProcessName()
    {
        try { return Environment.ProcessPath ?? "?"; }
        catch { return "?"; }
    }

    public static void Write(string line)
    {
        if (!Enabled) return;
        try
        {
            string dir = Environment.GetEnvironmentVariable("EVIDENCE_ARTIFACT_DIR");
            if (string.IsNullOrEmpty(dir)) return;
            string raw = Path.Combine(dir, "raw");
            Directory.CreateDirectory(raw);
            string file = Path.Combine(raw, "dotnet-hook-" + Environment.ProcessId + ".log");
            lock (Gate)
            {
                File.AppendAllText(file, DateTime.UtcNow.ToString("o") + " " + line + "\n");
            }
        }
        catch
        {
        }
    }
}

internal sealed class LoopbackRecordingProxy : IWebProxy
{
    private readonly Uri recorder;
    private readonly IWebProxy previous;

    public LoopbackRecordingProxy(Uri recorder, IWebProxy previous)
    {
        this.recorder = recorder;
        this.previous = previous;
    }

    public ICredentials Credentials
    {
        get { return previous == null ? null : previous.Credentials; }
        set { if (previous != null) previous.Credentials = value; }
    }

    public Uri GetProxy(Uri destination)
    {
        if (IsRecorded(destination))
        {
            HookLog.Write("GetProxy " + destination + " -> recorder " + recorder);
            return recorder;
        }
        Uri chosen = previous == null ? destination : previous.GetProxy(destination);
        HookLog.Write("GetProxy " + destination + " -> previous " + chosen);
        return chosen;
    }

    public bool IsBypassed(Uri host)
    {
        if (IsRecorded(host))
        {
            HookLog.Write("IsBypassed " + host + " -> false (recorded)");
            return false;
        }
        bool bypassed = previous == null || previous.IsBypassed(host);
        HookLog.Write("IsBypassed " + host + " -> " + bypassed + " (previous)");
        return bypassed;
    }

    // The declared hosts in EVIDENCE_STUB_HOSTS (a JSON object), read without a JSON parser.
    private static readonly HashSet<string> StubHosts = ReadStubHosts();

    private static HashSet<string> ReadStubHosts()
    {
        var hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            string raw = Environment.GetEnvironmentVariable("EVIDENCE_STUB_HOSTS");
            if (string.IsNullOrEmpty(raw)) return hosts;
            foreach (Match m in Regex.Matches(raw, "\"([a-z0-9.-]{1,253})\"\\s*:\\s*\\d{4,5}",
                         RegexOptions.IgnoreCase))
            {
                string host = m.Groups[1].Value.TrimEnd('.');
                if (!IsLoopback(host)) hosts.Add(host);
            }
        }
        catch
        {
        }
        return hosts;
    }

    private static bool IsRecorded(Uri uri)
    {
        try
        {
            if (uri == null || !uri.IsAbsoluteUri) return false;
            if (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)) return false;
            return IsLoopback(uri.Host) || StubHosts.Contains(uri.Host.TrimEnd('.'));
        }
        catch
        {
            return false;
        }
    }

    // localhost names, 0.0.0.0, and any spelling of a loopback address (127.x.x.x, ::1,
    // ::ffff:127.0.0.1). A host with a colon is a literal and is never resolved.
    private static bool IsLoopback(string host)
    {
        if (string.IsNullOrEmpty(host)) return false;
        string h = host.Trim().ToLowerInvariant();
        if (h.StartsWith("[") && h.EndsWith("]")) h = h.Substring(1, h.Length - 2);
        if (h == "localhost" || h.EndsWith(".localhost") || h == "0.0.0.0") return true;
        IPAddress ip;
        if (IPAddress.TryParse(h, out ip))
        {
            // Short IPv4 spellings (127.1) are accepted by .NET but not by the recorder.
            if (ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork && h.Split('.').Length != 4) return false;
            return IPAddress.IsLoopback(ip);
        }
        return false;
    }
}
