// Loaded with JAVA_TOOL_OPTIONS=-javaagent:evidence-agent.jar=<port> by the evidence
// runner (runner/src/lang/jvm.ts), which compiles it once per instance. It makes
// the JVM's default ProxySelector send plain-HTTP calls to loopback hosts through the
// runner's recording proxy (runner/src/lang/recording-proxy.ts). The system properties
// http.proxyHost and http.nonProxyHosts cannot do this: since JDK 9 the default
// selector never proxies loopback addresses, whatever nonProxyHosts says.
// HttpURLConnection, java.net.http.HttpClient and OkHttp consult the default
// selector. Nothing here may break the program: any failure leaves it unchanged.
import java.io.IOException;
import java.lang.instrument.Instrumentation;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.SocketAddress;
import java.net.URI;
import java.util.List;

public final class EvidenceAgent {
  public static void premain(String args) {
    try {
      final int port = Integer.parseInt(args.trim());
      final ProxySelector previous = ProxySelector.getDefault();
      final List<Proxy> via = List.of(new Proxy(Proxy.Type.HTTP, new InetSocketAddress("127.0.0.1", port)));
      ProxySelector.setDefault(new ProxySelector() {
        @Override public List<Proxy> select(URI uri) {
          if (uri != null && "http".equalsIgnoreCase(uri.getScheme()) && loopback(uri.getHost())) return via;
          return previous == null ? List.of(Proxy.NO_PROXY) : previous.select(uri);
        }
        @Override public void connectFailed(URI uri, SocketAddress sa, IOException ioe) {
          if (previous != null) previous.connectFailed(uri, sa, ioe);
        }
      });
    } catch (Throwable ignored) {
    }
  }

  static boolean loopback(String host) {
    if (host == null) return false;
    String h = host.toLowerCase();
    if (h.startsWith("[") && h.endsWith("]")) h = h.substring(1, h.length() - 1);
    if (h.equals("localhost") || h.endsWith(".localhost") || h.equals("0.0.0.0")) return true;
    if (h.matches("127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}")) return true;
    // An IPv6 literal in any spelling (::1, 0:0:0:0:0:0:0:1, ::ffff:127.0.0.1, ::ffff:7f00:1).
    // A string with a colon is parsed as a literal, never resolved through DNS.
    if (h.indexOf(':') >= 0) {
      try {
        return InetAddress.getByName(h).isLoopbackAddress();
      } catch (Exception e) {
        return false;
      }
    }
    return false;
  }
}
