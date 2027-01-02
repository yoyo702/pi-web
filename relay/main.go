// Command tianforge-relay lets browsers open a TianForge hub that has no address of its own, without reading
// what passes. See docs/product/relay.md and deploy/relay.md.
//
//	TIANFORGE_RELAY_DOMAIN     its name; `*.<name>` must point at the same server (required)
//	TIANFORGE_RELAY_DATA       where its access key, certificate and Let's Encrypt account are (~/.tianforge-relay)
//	TIANFORGE_RELAY_PORT       443, and TIANFORGE_RELAY_HTTP_PORT 80: Let's Encrypt checks come to port 80
//	TIANFORGE_RELAY_HOST       the address to listen on (all)
//	TIANFORGE_RELAY_ACME_EMAIL for Let's Encrypt's notices; TIANFORGE_RELAY_ACME_STAGING=1 uses its test service
//	TIANFORGE_RELAY_CERT, _KEY a certificate of one's own instead of Let's Encrypt
//	TIANFORGE_RELAY_RESOLVER   host:port of the DNS server hubs' own names are checked with (the system's)
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

var version = "dev"

const help = `Usage: tianforge-relay <command>   a relay, so that hubs without an address of their own can be reached

  run       Run the relay (set TIANFORGE_RELAY_DOMAIN; see deploy/relay.md)
  link      Print the link to paste into a hub's Hub devices & pairing → Relay
  new-key   Make a new access key: hubs signed in with the old one are refused
  version   Print the version`

var domainPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)
var accessKeyPattern = regexp.MustCompile(`^tfr_[A-Za-z0-9_-]{43}$`)

type settings struct {
	domain, data, host, email string
	port, httpPort            int
	staging                   bool
	certFile, keyFile         string
	resolver                  string
}

func readSettings(env func(string) string) (settings, error) {
	s := settings{domain: strings.TrimSuffix(strings.ToLower(strings.TrimSpace(env("TIANFORGE_RELAY_DOMAIN"))), "."),
		host: env("TIANFORGE_RELAY_HOST"), email: env("TIANFORGE_RELAY_ACME_EMAIL"), staging: env("TIANFORGE_RELAY_ACME_STAGING") == "1",
		certFile: env("TIANFORGE_RELAY_CERT"), keyFile: env("TIANFORGE_RELAY_KEY"), resolver: env("TIANFORGE_RELAY_RESOLVER")}
	if s.resolver != "" {
		if _, _, err := net.SplitHostPort(s.resolver); err != nil {
			return s, errors.New("TIANFORGE_RELAY_RESOLVER must be host:port, such as 1.1.1.1:53")
		}
	}
	if len(s.domain) > 200 || !domainPattern.MatchString(s.domain) {
		return s, errors.New("set TIANFORGE_RELAY_DOMAIN to the relay's name, such as relay.example.com")
	}
	s.data = env("TIANFORGE_RELAY_DATA")
	if s.data == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return s, err
		}
		s.data = filepath.Join(home, ".tianforge-relay")
	}
	s.data, _ = filepath.Abs(s.data)
	for _, p := range []struct {
		name     string
		fallback int
		into     *int
	}{{"TIANFORGE_RELAY_PORT", 443, &s.port}, {"TIANFORGE_RELAY_HTTP_PORT", 80, &s.httpPort}} {
		*p.into = p.fallback
		if value := env(p.name); value != "" {
			n, err := strconv.Atoi(value)
			if err != nil || n < 1 || n > 65535 {
				return s, fmt.Errorf("%s must be a port number", p.name)
			}
			*p.into = n
		}
	}
	if (s.certFile == "") != (s.keyFile == "") {
		return s, errors.New("a certificate of one's own needs both TIANFORGE_RELAY_CERT and TIANFORGE_RELAY_KEY")
	}
	return s, nil
}

// origin is what hubs sign for: the link names the port too when it is not 443.
func (s settings) origin() string {
	if s.port == 443 {
		return "https://" + s.domain
	}
	return fmt.Sprintf("https://%s:%d", s.domain, s.port)
}

// writePrivate replaces a file atomically, readable by this user only.
func writePrivate(file string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(file), ".write-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if err := temp.Chmod(0o600); err != nil {
		temp.Close()
		return err
	}
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return os.Rename(temp.Name(), file)
}

// accessKey is the key hubs sign in with, made on first use.
func accessKey(data string, renew bool) (string, error) {
	file := filepath.Join(data, "access-key.json")
	var saved struct{ Key string }
	if !renew {
		if b, err := os.ReadFile(file); err == nil {
			if json.Unmarshal(b, &saved) == nil && accessKeyPattern.MatchString(saved.Key) {
				return saved.Key, nil
			}
			return "", fmt.Errorf("%s cannot be read; `new-key` makes a new one", file)
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	key := "tfr_" + randomToken()
	b, _ := json.Marshal(map[string]string{"key": key})
	return key, writePrivate(file, b)
}

func run(s settings) error {
	key, err := accessKey(s.data, false)
	if err != nil {
		return err
	}
	r := &Relay{Domain: s.domain, Origin: s.origin(), AccessKey: key, Version: version, Limits: DefaultLimits}
	if s.resolver != "" {
		r.Resolver = &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, s.resolver)
		}}
	}
	redirect := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		http.Redirect(w, req, s.origin()+req.URL.RequestURI(), http.StatusMovedPermanently)
	})
	if s.certFile != "" {
		own, err := tls.LoadX509KeyPair(s.certFile, s.keyFile)
		if err != nil {
			return fmt.Errorf("TIANFORGE_RELAY_CERT cannot be used: %w", err)
		}
		leaf, err := x509.ParseCertificate(own.Certificate[0])
		if err != nil || leaf.VerifyHostname(s.domain) != nil {
			return fmt.Errorf("TIANFORGE_RELAY_CERT is not for %s", s.domain)
		}
		r.Certificate = func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return &own, nil }
		r.Challenge = redirect
	} else {
		manager := &autocert.Manager{Prompt: autocert.AcceptTOS, HostPolicy: autocert.HostWhitelist(s.domain),
			Cache: autocert.DirCache(filepath.Join(s.data, "autocert")), Email: s.email}
		if s.staging {
			manager.Client = &acme.Client{DirectoryURL: "https://acme-staging-v02.api.letsencrypt.org/directory"}
		}
		r.Certificate = manager.GetCertificate
		r.Challenge = manager.HTTPHandler(redirect)
	}
	r.Start()

	listen := func(port int, take func(net.Conn)) (net.Listener, error) {
		l, err := net.Listen("tcp", net.JoinHostPort(s.host, strconv.Itoa(port)))
		if err != nil {
			return nil, err
		}
		go func() {
			for {
				conn, err := l.Accept()
				if err != nil {
					if errors.Is(err, net.ErrClosed) {
						return
					}
					time.Sleep(50 * time.Millisecond)
					continue
				}
				go take(conn)
			}
		}()
		return l, nil
	}
	plain, err := listen(s.httpPort, r.HTTP)
	if err != nil {
		return err
	}
	secure, err := listen(s.port, r.TLS)
	if err != nil {
		return err
	}
	fmt.Printf("Relay ready for %s on ports %d and %d.\n", s.domain, s.port, s.httpPort)

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	<-signals
	fmt.Println("Relay stopping: hubs are told to sign in again.")
	r.Drain()
	secure.Close()
	plain.Close()
	select {
	case <-signals:
	case <-time.After(10 * time.Second):
	}
	r.Close()
	return nil
}

func main() {
	command := "help"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	if err := runCommand(command, os.Getenv); err != nil {
		if errors.Is(err, errUsage) {
			fmt.Println(help)
		} else {
			fmt.Fprintln(os.Stderr, err)
		}
		os.Exit(1)
	}
}

func runCommand(command string, env func(string) string) error {
	switch command {
	case "run":
		s, err := readSettings(env)
		if err != nil {
			return err
		}
		return run(s)
	case "link", "new-key":
		s, err := readSettings(env)
		if err != nil {
			return err
		}
		key, err := accessKey(s.data, command == "new-key")
		if err != nil {
			return err
		}
		if command == "new-key" {
			fmt.Println("New access key made. Restart the relay, then paste the link into each hub again.")
		}
		fmt.Printf("%s#key=%s\n", s.origin(), key)
		fmt.Println("Keep it to yourself: whoever has it can put a hub on this relay.")
		return nil
	case "version":
		fmt.Println(version)
		return nil
	case "help", "--help", "-h":
		fmt.Println(help)
		return nil
	}
	return errUsage
}
