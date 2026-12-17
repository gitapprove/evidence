# Sourced by the JVM install commands (runner/src/lang/jvm.ts). Java does not read
# SSL_CERT_FILE, so when the install egress re-signs TLS with a CA of its own, a
# trust store holding the JDK's CAs plus that one is made and handed to the build
# tool's JVMs. Does nothing, and never fails, when there is no such CA.
if [ -n "$SSL_CERT_FILE" ] && [ -f "$SSL_CERT_FILE" ] && command -v keytool >/dev/null 2>&1 && command -v java >/dev/null 2>&1; then
  EVIDENCE_JTS="$HOME/.evidence-jvm/truststore.jks"
  EVIDENCE_CACERTS="$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")/lib/security/cacerts"
  mkdir -p "$HOME/.evidence-jvm" 2>/dev/null
  if [ -f "$EVIDENCE_CACERTS" ] && cp "$EVIDENCE_CACERTS" "$EVIDENCE_JTS" 2>/dev/null && chmod u+w "$EVIDENCE_JTS" &&
    keytool -importcert -noprompt -trustcacerts -alias evidence-install-ca -file "$SSL_CERT_FILE" -keystore "$EVIDENCE_JTS" -storepass changeit >/dev/null 2>&1; then
    export JAVA_TOOL_OPTIONS="-Djavax.net.ssl.trustStore=\"$EVIDENCE_JTS\" -Djavax.net.ssl.trustStorePassword=changeit"
  fi
fi
true
