<?php
// Routes a PHP test process's plain-HTTP client traffic through the runner's
// recording proxy (runner/src/lang/recording-proxy.ts), without editing tests.
// Loaded with `php -d auto_prepend_file=<this file> vendor/bin/phpunit ...` (a
// command line flag, not the environment, so a PHP server the tests start does not
// load it too). The proxy port arrives in EVIDENCE_PHP_PROXY_PORT. Nothing here may
// throw into the test: on any problem the process runs unchanged.
//
//  - curl (curl_*, Guzzle's curl handler, Symfony HttpClient's CurlHttpClient,
//    Laravel's Http facade): libcurl reads `http_proxy` from the process
//    environment on every request and, with no no_proxy set, proxies loopback
//    hosts as well, so putenv() here is enough. Guzzle reads HTTP_PROXY/NO_PROXY
//    itself in the CLI and sets CURLOPT_PROXY from them.
//  - Symfony's NativeHttpClient reads `$_SERVER['http_proxy']`, so that is set too.
//  - PHP streams (file_get_contents('http://...'), fopen): the default stream
//    context gets the proxy. A call that passes its own context is not captured
//    (PHP does not merge the default context into an explicit one).
//
// Every plain-HTTP request of the process goes through the proxy, which forwards
// loopback targets and destroys the connection for anything else (no response, as
// on an unreachable network: curl error, file_get_contents false). One exception:
// a declared host stub's host (lib/evidence/authoring/stubs.ts) is forwarded to
// the capture script's fake on loopback, so a hosts stub covers a PHP process's
// plain-http calls; an https call to a declared host is not proxied (https_proxy
// is not set) and cannot be downgraded to the fake, so it fails and the agent is
// told to point the app at the fake through its setting (a stub's env).
//
// Limits:
//  - https: PHP applies the default stream context's `http` options to https://
//    streams as well and offers no way to scope them to plain http, so
//    file_get_contents('https://...') sends CONNECT to the proxy. A loopback target
//    is tunnelled transparently (unrecorded, TLS end to end), anything else is
//    destroyed. libcurl only proxies https with https_proxy, which is not set.
//  - Child processes: putenv() changes the process environment, which proc_open,
//    Symfony Process and exec() children inherit (a `php -S` app server, a Python
//    helper). Their own http_proxy-aware clients are routed through the proxy too,
//    so a loopback call they make is recorded and attributed to the running test,
//    and a call to a non-loopback host fails. The auto_prepend_file itself is not
//    inherited (it is a command line flag).
(static function (): void {
    try {
        $port = getenv('EVIDENCE_PHP_PROXY_PORT');
        if (!is_string($port) || !preg_match('/^[0-9]{1,5}$/', $port)) {
            return;
        }
        $proxy = 'http://127.0.0.1:' . $port;
        foreach (['http_proxy', 'HTTP_PROXY'] as $name) {
            putenv($name . '=' . $proxy);
            $_SERVER[$name] = $proxy;
            $_ENV[$name] = $proxy;
        }
        // A no_proxy list (libcurl, Guzzle, Symfony) could exempt loopback hosts.
        foreach (['no_proxy', 'NO_PROXY'] as $name) {
            putenv($name);
            unset($_SERVER[$name], $_ENV[$name]);
        }
        if (function_exists('stream_context_set_default')) {
            stream_context_set_default([
                'http' => [
                    'proxy' => 'tcp://127.0.0.1:' . $port,
                    'request_fulluri' => true,
                ],
            ]);
        }
    } catch (\Throwable $e) {
        // the test runs without capture
    }
})();
