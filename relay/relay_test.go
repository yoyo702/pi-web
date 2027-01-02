package main

import (
	"crypto/ed25519"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// clientHello is what a browser sends first when it asks for `name`.
func clientHello(t *testing.T, name string) []byte {
	t.Helper()
	client, server := net.Pipe()
	defer server.Close()
	go func() {
		_ = tls.Client(client, &tls.Config{ServerName: name, InsecureSkipVerify: true}).Handshake()
		client.Close()
	}()
	buffer := make([]byte, 16<<10)
	_ = server.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := server.Read(buffer)
	if err != nil {
		t.Fatal(err)
	}
	return buffer[:n]
}

func TestServerNameFromClientHello(t *testing.T) {
	hello := clientHello(t, "Abc.Relay.Test")
	if name, more := serverName(hello); name != "abc.relay.test" || more {
		t.Fatalf("got %q %v", name, more)
	}
	if name, more := serverName(hello[:20]); name != "" || !more {
		t.Fatalf("a piece: got %q %v", name, more)
	}
	if name, more := serverName([]byte("GET / HTTP/1.1\r\n")); name != "" || more {
		t.Fatalf("plain HTTP: got %q %v", name, more)
	}
	// Cut anywhere, it never panics and never names something else.
	for i := range hello {
		if name, _ := serverName(hello[:i]); name != "" && name != "abc.relay.test" {
			t.Fatalf("cut at %d: %q", i, name)
		}
	}
}

func TestRequestHost(t *testing.T) {
	host, path, more := requestHost([]byte("GET /a HTTP/1.1\r\nHost: X.relay.test:80\r\n\r\n"))
	if host != "x.relay.test" || path != "/a" || more {
		t.Fatalf("got %q %q %v", host, path, more)
	}
	if _, _, more := requestHost([]byte("GET /a HTTP/1.1\r\n")); !more {
		t.Fatal("a head not yet complete needs more")
	}
	if host, _, more := requestHost([]byte("GET /a HTTP/1.1\r\nHost: bad host\r\n\r\n")); host != "" || more {
		t.Fatal("an invalid name is refused")
	}
}

// The hub computes the same id and signs the same text (server/relay/protocol.cjs).
func TestHostIDAndSignIn(t *testing.T) {
	public, private, _ := ed25519.GenerateKey(nil)
	id := hostID(public)
	if !hostIDPattern.MatchString(id) {
		t.Fatalf("id %q", id)
	}
	r := &Relay{Origin: "https://relay.example.com", AccessKey: "tfr_" + strings.Repeat("a", 43)}
	nonce := randomToken()
	sig := ed25519.Sign(private, []byte(signedText(r.Origin, id, nonce)))
	pub, s := base64.RawURLEncoding.EncodeToString(public), base64.RawURLEncoding.EncodeToString(sig)
	if !r.signedIn(id, nonce, pub, s, r.AccessKey) {
		t.Fatal("a right sign-in is refused")
	}
	for name, attempt := range map[string][4]string{
		"wrong key":     {id, nonce, pub, "tfr_" + strings.Repeat("b", 43)},
		"another nonce": {id, randomToken(), pub, r.AccessKey},
		"another id":    {strings.Repeat("a", 26), nonce, pub, r.AccessKey},
	} {
		if r.signedIn(attempt[0], attempt[1], attempt[2], s, attempt[3]) {
			t.Fatalf("%s is let in", name)
		}
	}
	other := &Relay{Origin: "https://elsewhere.example.com", AccessKey: r.AccessKey}
	if other.signedIn(id, nonce, pub, s, r.AccessKey) {
		t.Fatal("a signature for another relay is let in")
	}
}

func TestSettings(t *testing.T) {
	env := func(values map[string]string) func(string) string { return func(k string) string { return values[k] } }
	if _, err := readSettings(env(nil)); err == nil || !strings.Contains(err.Error(), "TIANFORGE_RELAY_DOMAIN") {
		t.Fatal(err)
	}
	if _, err := readSettings(env(map[string]string{"TIANFORGE_RELAY_DOMAIN": "relay.example.com", "TIANFORGE_RELAY_PORT": "x"})); err == nil {
		t.Fatal("a port that is no number is taken")
	}
	if _, err := readSettings(env(map[string]string{"TIANFORGE_RELAY_DOMAIN": "relay.example.com", "TIANFORGE_RELAY_CERT": "/x"})); err == nil {
		t.Fatal("a certificate without its key is taken")
	}
	s, err := readSettings(env(map[string]string{"TIANFORGE_RELAY_DOMAIN": "Relay.Example.com.", "TIANFORGE_RELAY_DATA": t.TempDir()}))
	if err != nil || s.domain != "relay.example.com" || s.port != 443 || s.httpPort != 80 || s.origin() != "https://relay.example.com" {
		t.Fatalf("%+v %v", s, err)
	}
	s.port = 8443
	if s.origin() != "https://relay.example.com:8443" {
		t.Fatal(s.origin())
	}
}

func TestAccessKey(t *testing.T) {
	data := t.TempDir()
	key, err := accessKey(data, false)
	if err != nil || !accessKeyPattern.MatchString(key) {
		t.Fatal(key, err)
	}
	if again, _ := accessKey(data, false); again != key {
		t.Fatal("the key changed")
	}
	if renewed, _ := accessKey(data, true); renewed == key {
		t.Fatal("new-key kept the key")
	}
	info, _ := os.Stat(filepath.Join(data, "access-key.json"))
	if info.Mode().Perm() != 0o600 {
		t.Fatal(info.Mode())
	}
	var saved map[string]string
	b, _ := os.ReadFile(filepath.Join(data, "access-key.json"))
	if json.Unmarshal(b, &saved) != nil || !regexp.MustCompile(`^tfr_`).MatchString(saved["key"]) {
		t.Fatal(string(b))
	}
	if err := os.WriteFile(filepath.Join(data, "access-key.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := accessKey(data, false); err == nil {
		t.Fatal("a damaged key file is written over")
	}
}

func TestLimiter(t *testing.T) {
	l := newLimiter(2)
	if !l.allow("a") || !l.allow("a") || l.allow("a") || !l.allow("b") {
		t.Fatal("limits per key")
	}
}

// One address cannot take every place; a place is given back once its connection closes.
func TestConnectionsPerAddress(t *testing.T) {
	r := &Relay{Domain: "relay.test", Limits: DefaultLimits}
	r.Limits.ConnectionsPerIP = 2
	r.Start()
	defer r.Close()
	conn := func(ip string) net.Conn {
		a, b := net.Pipe()
		t.Cleanup(func() { a.Close(); b.Close() })
		return addressed{a, &net.TCPAddr{IP: net.ParseIP(ip), Port: 1}}
	}
	var releases []func()
	for range 2 {
		release, ok := r.admit(conn("192.0.2.1"))
		if !ok {
			t.Fatal("refused below the limit")
		}
		releases = append(releases, release)
	}
	if _, ok := r.admit(conn("192.0.2.1")); ok {
		t.Fatal("a third connection of one address is let in")
	}
	if _, ok := r.admit(conn("192.0.2.2")); !ok {
		t.Fatal("another address is refused")
	}
	releases[0]()
	if _, ok := r.admit(conn("192.0.2.1")); !ok {
		t.Fatal("a freed place is not given back")
	}
}

type addressed struct {
	net.Conn
	remote net.Addr
}

func (a addressed) RemoteAddr() net.Addr { return a.remote }
