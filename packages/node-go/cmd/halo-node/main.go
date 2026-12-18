// halo-node: the linked-machine client (wire v1, tool output like the server's
// own file tools). Design: .halo/docs/design/node.md.
package main

import (
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	_ "golang.org/x/crypto/x509roots/fallback" // only used when the system pool is missing

	"github.com/turmind/halo-agent/packages/node-go/internal/client"
	"github.com/turmind/halo-agent/packages/node-go/internal/exec"
	"github.com/turmind/halo-agent/packages/node-go/internal/jsv"
	"github.com/turmind/halo-agent/packages/node-go/internal/nodepath"
	"github.com/turmind/halo-agent/packages/node-go/internal/protocol"
)

var version = "dev"

const help = `Usage: halo-node --server <url> [--root <dir>] [--token <t>] [--allow-shell] [--proxy <url>] [--header "Name: value"]

Link this machine to a workspace on a halo server, so that workspace's
full-access agents can read, write and search files here (node_* tools) and,
with --allow-shell, run commands. Runs in the foreground; Ctrl-C to stop.
Needs no ` + "`halo setup`" + ` and no model keys on this machine.

Flags:
  --server <url>     http(s)://host:port of the server (ws(s):// also accepted)
  --root <dir>       folder to share — every path the agent uses must stay
                     inside it. Omit it for whole-machine mode: any path this
                     user can reach, relative paths from the current dir.
  --token <t>        pairing token (Admin → Channels → Linked machines). Prefer
                     the HALO_NODE_TOKEN env var: a flag shows up in ps and
                     shell history.
  --allow-shell      let the agent run commands (node_run), as this user and
                     not sandboxed; their cwd stays inside --root. Off by default.
  --proxy <url>      http(s):// forward proxy for the connection, e.g.
                     --proxy http://127.0.0.1:12334 (user:pass@ allowed). When
                     given, HTTPS_PROXY / HTTP_PROXY / NO_PROXY are ignored.
  --header "N: v"    optional, repeatable. Extra header on the connection, for
                     an auth proxy in front of the server (cookie, CF-Access-*).
`

type headerList []string

func (h *headerList) String() string     { return strings.Join(*h, ", ") }
func (h *headerList) Set(v string) error { *h = append(*h, v); return nil }

// httpToken is Node's checkIsHttpToken (RFC 7230 tchar+).
func httpToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0) {
			return false
		}
	}
	return true
}

// headerValue is Node's checkInvalidHeaderChar inverted: HTAB, 0x20-0x7E and
// 0x80-0xFF per UTF-16 unit (a code point above U+00FF is invalid too).
func headerValue(s string) bool {
	for _, r := range s {
		if r != '\t' && (r < 0x20 || r == 0x7f || r > 0xff) {
			return false
		}
	}
	return true
}

// proxyPort: absent, or 1-65535 (url.Parse takes any digit run).
func proxyPort(p string) bool {
	if p == "" {
		return true
	}
	n, err := strconv.Atoi(p)
	return err == nil && n >= 1 && n <= 65535
}

func fail(msg string) {
	fmt.Fprintf(os.Stderr, "halo-node: %s\n\n%s", msg, help)
	os.Exit(1)
}

// shellTimeoutMs is config.timeout.shellExec: HALO_SHELL_TIMEOUT via parseInt,
// default 120000 (~/.halo/secrets settings yaml isn't read on the machine).
func shellTimeoutMs() int64 {
	if v, ok := os.LookupEnv("HALO_SHELL_TIMEOUT"); ok {
		if n, ok := jsv.ParseInt(v); ok {
			return n
		}
	}
	return 120000
}

func main() {
	fs := flag.NewFlagSet("halo-node", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	server := fs.String("server", "", "")
	root := fs.String("root", "", "")
	token := fs.String("token", "", "")
	allowShell := fs.Bool("allow-shell", false, "")
	proxyArg := fs.String("proxy", "", "")
	showVersion := fs.Bool("version", false, "")
	var headers headerList
	fs.Var(&headers, "header", "")
	if err := fs.Parse(os.Args[1:]); err != nil {
		if err == flag.ErrHelp {
			fmt.Fprint(os.Stderr, help)
			return
		}
		fail(err.Error())
	}
	if *showVersion {
		fmt.Println("halo-node " + version)
		return
	}
	if fs.NArg() > 0 {
		fail(fmt.Sprintf("unexpected argument '%s'", fs.Arg(0)))
	}
	rootSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "root" {
			rootSet = true
		}
	})
	tok := *token
	tokenSet := false
	fs.Visit(func(f *flag.Flag) { tokenSet = tokenSet || f.Name == "token" })
	if !tokenSet { // the env only when --token is absent: an explicit --token "" stays ""
		tok = os.Getenv("HALO_NODE_TOKEN")
	}
	_ = os.Unsetenv("HALO_NODE_TOKEN")
	if *server == "" {
		fail("--server is required")
	}
	if tok == "" {
		fail("--token (or HALO_NODE_TOKEN) is required")
	}
	hdr := http.Header{}
	host := ""
	// Repeated --header names: first-seen order, last value wins.
	var hdrNames []string
	hdrVals := map[string]string{}
	for _, h := range headers {
		i := strings.Index(h, ":")
		if i <= 0 {
			fail(fmt.Sprintf("invalid --header (expected \"Name: value\"): %s", h))
		}
		name, val := strings.TrimSpace(h[:i]), strings.TrimSpace(h[i+1:])
		if _, seen := hdrVals[name]; !seen {
			hdrNames = append(hdrNames, name)
		}
		hdrVals[name] = val
		if strings.EqualFold(name, "host") {
			host = val
			continue
		}
		hdr.Set(name, val)
	}
	if _, err := client.WSURL(*server); err != nil {
		fail(err.Error())
	}
	var proxy *url.URL
	fs.Visit(func(f *flag.Flag) {
		if f.Name != "proxy" {
			return
		}
		// The value is never echoed: it may carry user:pass@. A password with a
		// raw / ? # ends the authority early (`http://u:1234/x@h` parses as host
		// u:1234, path /x@h), so anything after the host is refused.
		u, err := url.Parse(*proxyArg)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Opaque != "" || u.Hostname() == "" ||
			(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || !proxyPort(u.Port()) {
			fail("--proxy must be an http:// or https:// URL with a host, e.g. http://127.0.0.1:12334")
		}
		proxy = u
	})

	logf := func(s string) { os.Stdout.WriteString(s + "\n") }
	whole := !rootSet || *root == "/"
	var rootPath *string
	base, rootArg := "", ""
	if !whole {
		if !nodepath.Supported(*root) {
			fail(fmt.Sprintf("--root %s: unsupported Windows path", *root))
		}
		abs, _ := filepath.Abs(*root)
		real, err := nodepath.Realpath(abs)
		if err != nil {
			fail(fmt.Sprintf("--root %s: no such directory", *root))
		}
		if st, err := os.Stat(real); err != nil || !st.IsDir() {
			fail(fmt.Sprintf("--root %s: not a directory", *root))
		}
		rootPath, base, rootArg = &real, real, abs
	} else {
		wd, err := os.Getwd()
		if err != nil {
			fail(fmt.Sprintf("current directory: %v", err))
		}
		base, err = nodepath.Realpath(wd)
		if err != nil {
			fail(fmt.Sprintf("current directory %s: %v", wd, err))
		}
	}
	timeout := shellTimeoutMs()
	hostname, _ := os.Hostname()
	info := protocol.NodeInfo{
		Root: rootPath, Base: base, Shell: *allowShell, ShellTimeoutMs: timeout,
		OS: nodeOS, Hostname: hostname, Version: version,
	}
	if whole {
		if !rootSet {
			logf("[Node] whole-machine mode: no --root given, paths are not limited to a folder — pass --root <folder> to limit them")
		} else {
			logf("[Node] whole-machine mode (--root /): paths are not limited to a folder")
		}
		logf(fmt.Sprintf("[Node] sharing this machine (relative paths from %s) → %s", base, *server))
	} else {
		logf(fmt.Sprintf("[Node] sharing %s → %s", base, *server))
	}
	if proxy != nil { // never the userinfo, in any form (Redacted keeps a bare user)
		logf("[Node] connecting through proxy " + proxy.Scheme + "://" + proxy.Host)
	}
	if *allowShell {
		name := os.Getenv("USER")
		if u, err := user.Current(); err == nil {
			name = u.Username
		}
		inRoot := ""
		if !whole {
			inRoot = "cwd stays inside root, "
		}
		logf(fmt.Sprintf("[Node] --allow-shell: agent can run any command as %s; %sthe command itself is not confined", name, inRoot))
	}
	scopeRoot := ""
	if !whole {
		scopeRoot = base
	}
	ex := exec.New(exec.Scope{Root: scopeRoot, RootArg: rootArg, Base: base, AllowShell: *allowShell, ShellTimeoutMs: timeout, Log: logf})

	// Node's validateHeaderName / Value rules per header (checked after the
	// startup lines above): exit 1, no retry.
	for _, name := range hdrNames {
		if !httpToken(name) {
			fail(fmt.Sprintf("Header name must be a valid HTTP token [\"%s\"]", name))
		}
		if !headerValue(hdrVals[name]) {
			fail(fmt.Sprintf("Invalid character in header content [\"%s\"]", name))
		}
	}
	// The token goes out as `authorization: Bearer <token>`, after the --header values.
	if !headerValue("Bearer " + tok) {
		fail(`Invalid character in header content ["authorization"]`)
	}

	stop := make(chan struct{})
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() { <-sig; close(stop) }()
	code, err := client.Run(client.Options{Server: *server, Token: tok, Headers: hdr, Host: host, Proxy: proxy, Info: info, Exec: ex, Log: logf}, stop)
	if err != nil {
		fail(err.Error())
	}
	os.Exit(code)
}
