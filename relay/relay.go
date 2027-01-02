package main

// The relay joins a browser to a hub that has no address the browser can reach. Hubs sign in on a socket of
// their own and stay signed in; a browser connects to `<hub id>.<domain>`, the relay tells that hub, which opens
// a socket for it, and the relay passes the bytes between the two. They are TLS the browser and the hub speak
// with each other, with the hub's own certificate: the relay cannot read them.
//
//	:443  `<domain>` is the relay's own (hubs sign in); `<id>.<domain>` goes to hub `id`, encrypted
//	:80   certificates are checked here: the relay's own, and each hub's, which goes to that hub unencrypted
//
// Its socket paths follow Kettu's relay protocol 1: /v1, /v1/ping, /v1/hosts/<id> (sign in) and
// /v1/hosts/<id>/accept/<token> (a device's socket). The hub's side is server/relay/relay-link.cjs.
//
// A hub may also bring names of its own (`names` at sign-in), such as hub.example.com, so that one address can
// lead to whichever relay DNS gives a browser. The relay takes a name only while its DNS says so: a TXT record
// `_tianforge.<name>` of `tianforge-hub=<id>`, checked at sign-in and every RecheckNames.

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base32"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	protocol   = 1
	maxMessage = 64 << 10
	// A connection is read until it says what it is, at most this much.
	maxSniff = 80 << 10
)

// Close codes, as Kettu's relay has them.
const (
	codeMalformed    websocket.StatusCode = 4400
	codeUnauthorized websocket.StatusCode = 4401
	codeOffline      websocket.StatusCode = 4404
	codeTimeout      websocket.StatusCode = 4408
	codeReplaced     websocket.StatusCode = 4409
	codeTooMany      websocket.StatusCode = 4429
)

type Limits struct {
	// No sign-in, no ClientHello or no request head within this closes the connection.
	Wait time.Duration
	// A hub that does not open a device's socket within this loses the device.
	Accept           time.Duration
	Ping             time.Duration
	DevicesPerHost   int
	DevicesPerMinute int
	SignInsPerMinute int
	Connections      int64
	// At once from one address, so that one cannot take every place.
	ConnectionsPerIP int
	// A connection to the relay's own name that sends no request for this long is closed.
	Idle time.Duration
	// How often a hub's own names are checked in DNS again, and at most how many it may bring.
	RecheckNames time.Duration
	NamesPerHost int
}

var DefaultLimits = Limits{Wait: 10 * time.Second, Accept: 10 * time.Second, Ping: 25 * time.Second,
	DevicesPerHost: 32, DevicesPerMinute: 240, SignInsPerMinute: 30, Connections: 4096, ConnectionsPerIP: 64, Idle: time.Minute,
	RecheckNames: 30 * time.Minute, NamesPerHost: 4}

var hostIDPattern = regexp.MustCompile(`^[a-z2-7]{26}$`)
var tokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
var lowerBase32 = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// hostID is a hub's id: the first 16 bytes of the SHA-256 of its raw Ed25519 public key, in base32. It is also
// the first label of its name.
func hostID(public []byte) string {
	sum := sha256.Sum256(public)
	return lowerBase32.EncodeToString(sum[:16])
}

// signedText is what a hub signs: bound to this relay, this id and this challenge.
func signedText(origin, id, nonce string) string {
	return fmt.Sprintf("tianforge-relay/%d\n%s\n%s\n%s", protocol, origin, id, nonce)
}

func randomToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// sameSecret compares in constant time, also keys of another length.
func sameSecret(a, b string) bool {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(x[:], y[:]) == 1
}

type Relay struct {
	Domain    string
	Origin    string
	AccessKey string
	Version   string
	Limits    Limits
	// The relay's own certificate; Challenge answers Let's Encrypt's checks for its own name.
	Certificate func(*tls.ClientHelloInfo) (*tls.Certificate, error)
	Challenge   http.Handler
	// Where hubs' own names are looked up; nil is the system's.
	Resolver *net.Resolver

	suffix string
	mu     sync.Mutex
	hosts  map[string]*host
	// A hub's own names that DNS says are its.
	named       map[string]*host
	connections atomic.Int64
	perIP       map[string]int
	draining    atomic.Bool
	devices     *limiter
	signIns     *limiter
	api, plain  *queue
	servers     []*http.Server
}

type host struct {
	id      string
	names   []string
	ws      *websocket.Conn
	pending map[string]*waiting
	devices int
	writeMu sync.Mutex
}

type waiting struct {
	conn     net.Conn
	buffered []byte
	timer    *time.Timer
}

func (h *host) send(v any) {
	b, _ := json.Marshal(v)
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = h.ws.Write(ctx, websocket.MessageText, b)
}

// Start prepares the relay's own servers; connections are then given to TLS and HTTP.
func (r *Relay) Start() {
	r.suffix = "." + r.Domain
	r.hosts = map[string]*host{}
	r.named = map[string]*host{}
	r.perIP = map[string]int{}
	r.devices = newLimiter(r.Limits.DevicesPerMinute)
	r.signIns = newLimiter(r.Limits.SignInsPerMinute)
	r.api, r.plain = newQueue(), newQueue()
	// No ReadTimeout: it would also end the hubs' sockets, which stay open.
	api := &http.Server{Handler: http.HandlerFunc(r.serveAPI), ReadHeaderTimeout: r.Limits.Wait, IdleTimeout: r.Limits.Idle,
		TLSConfig: &tls.Config{GetCertificate: r.Certificate, MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"}},
		ErrorLog:  log.New(io.Discard, "", 0)}
	plain := &http.Server{Handler: r.Challenge, ReadHeaderTimeout: r.Limits.Wait, ReadTimeout: r.Limits.Wait, WriteTimeout: r.Limits.Wait, IdleTimeout: r.Limits.Wait, ErrorLog: log.New(io.Discard, "", 0)}
	r.servers = []*http.Server{api, plain}
	go func() { _ = api.ServeTLS(r.api, "", "") }()
	go func() { _ = plain.Serve(r.plain) }()
}

func (r *Relay) serveAPI(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	path := req.URL.Path
	switch {
	case req.Method == http.MethodGet && path == "/v1":
		features := []string{}
		if r.draining.Load() {
			features = append(features, "drain")
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		_ = json.NewEncoder(w).Encode(map[string]any{"relay": "tianforge", "protocol": protocol, "features": features, "version": r.Version})
	case req.Method == http.MethodGet && path == "/v1/ping":
		w.WriteHeader(http.StatusNoContent)
	case strings.HasPrefix(path, "/v1/hosts/"):
		parts := strings.Split(strings.TrimPrefix(path, "/v1/hosts/"), "/")
		if r.draining.Load() || !hostIDPattern.MatchString(parts[0]) || !(len(parts) == 1 || (len(parts) == 3 && parts[1] == "accept" && tokenPattern.MatchString(parts[2]))) {
			http.NotFound(w, req)
			return
		}
		if !strings.EqualFold(req.Header.Get("Upgrade"), "websocket") {
			w.WriteHeader(http.StatusUpgradeRequired)
			return
		}
		// No Origin check: hubs are programs and send none. A web page gets nowhere here either: signing in
		// takes the access key, and a device's socket a token only its hub was told.
		ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled, InsecureSkipVerify: true})
		if err != nil {
			return
		}
		ws.SetReadLimit(maxMessage)
		ip, _, _ := net.SplitHostPort(req.RemoteAddr)
		if len(parts) == 3 {
			r.accept(ws, parts[0], parts[2])
		} else {
			r.control(ws, parts[0], ip)
		}
	default:
		http.NotFound(w, req)
	}
}

// control is a hub's socket: challenge, sign-in, then pings until it goes.
func (r *Relay) control(ws *websocket.Conn, id, ip string) {
	if !r.signIns.allow(ip) {
		ws.Close(codeTooMany, "too_many")
		return
	}
	nonce := randomToken()
	ctx, cancel := context.WithTimeout(context.Background(), r.Limits.Wait)
	challenge, _ := json.Marshal(map[string]string{"type": "challenge", "nonce": nonce})
	if ws.Write(ctx, websocket.MessageText, challenge) != nil {
		cancel()
		ws.CloseNow()
		return
	}
	kind, data, err := ws.Read(ctx)
	cancel()
	if err != nil {
		ws.Close(codeTimeout, "timeout")
		return
	}
	var message struct {
		Type, PublicKey, Signature, Token string
		Names                             []string
	}
	if kind != websocket.MessageText || json.Unmarshal(data, &message) != nil || message.Type != "sign-in" {
		ws.Close(codeMalformed, "malformed")
		return
	}
	if !r.signedIn(id, nonce, message.PublicKey, message.Signature, message.Token) {
		ws.Close(codeUnauthorized, "unauthorized")
		return
	}
	h := &host{id: id, ws: ws, pending: map[string]*waiting{}}
	accepted, refused := r.checkNames(id, message.Names)
	r.mu.Lock()
	before := r.hosts[id]
	r.hosts[id] = h
	h.names = accepted
	for _, name := range accepted {
		r.named[name] = h
	}
	r.mu.Unlock()
	if before != nil {
		before.send(map[string]string{"type": "replaced"})
		before.ws.Close(codeReplaced, "replaced")
	}
	h.send(map[string]any{"type": "ready", "name": id + r.suffix, "names": accepted, "refused": refused})
	if r.draining.Load() {
		h.send(map[string]string{"type": "drain"})
	}

	done := make(chan struct{})
	go r.keepAlive(ws, done)
	go r.recheck(h, message.Names, len(refused), done)
	for {
		kind, data, err := ws.Read(context.Background())
		if err != nil {
			break
		}
		if kind == websocket.MessageText && string(data) == "ping" {
			h.writeMu.Lock()
			wctx, wcancel := context.WithTimeout(context.Background(), 10*time.Second)
			_ = ws.Write(wctx, websocket.MessageText, []byte("pong"))
			wcancel()
			h.writeMu.Unlock()
			continue
		}
		ws.Close(codeMalformed, "malformed")
		break
	}
	close(done)
	r.mu.Lock()
	if r.hosts[id] == h {
		delete(r.hosts, id)
	}
	for _, name := range h.names {
		if r.named[name] == h {
			delete(r.named, name)
		}
	}
	pending := h.pending
	h.pending = map[string]*waiting{}
	r.mu.Unlock()
	for _, w := range pending {
		w.timer.Stop()
		w.conn.Close()
	}
	ws.CloseNow()
}

// refusal is why a hub's own name was not taken.
type refusal struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

// checkNames keeps the names whose DNS says they are hub `id`'s.
func (r *Relay) checkNames(id string, names []string) (accepted []string, refused []refusal) {
	accepted, refused = []string{}, []refusal{}
	seen := map[string]bool{}
	for _, raw := range names {
		name := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(raw)), ".")
		switch {
		case seen[name]:
			continue
		case len(accepted)+len(refused) >= r.Limits.NamesPerHost:
			refused = append(refused, refusal{name, "too_many"})
		case len(name) > 200 || !domainPattern.MatchString(name) || !strings.Contains(name, "."):
			refused = append(refused, refusal{name, "invalid"})
		case name == r.Domain || strings.HasSuffix(name, r.suffix):
			refused = append(refused, refusal{name, "relay_name"})
		default:
			if reason := r.ownedBy(id, name); reason != "" {
				refused = append(refused, refusal{name, reason})
			} else {
				accepted = append(accepted, name)
			}
		}
		seen[name] = true
	}
	return accepted, refused
}

// ownedBy is empty when `_tianforge.<name>` has `tianforge-hub=<id>`, else why not.
func (r *Relay) ownedBy(id, name string) string {
	resolver := r.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	records, err := resolver.LookupTXT(ctx, "_tianforge."+name)
	if err != nil {
		var dnsError *net.DNSError
		if errors.As(err, &dnsError) && dnsError.IsNotFound {
			return "no_record"
		}
		return "dns_failed"
	}
	for _, record := range records {
		if strings.TrimSpace(record) == "tianforge-hub="+id {
			return ""
		}
	}
	return "other_hub"
}

// recheck drops a hub's own names once DNS no longer says they are its, and takes them when it comes to say so.
// A name DNS could not be asked about stays as it was. While any is refused it asks more often.
func (r *Relay) recheck(h *host, names []string, refusedAtStart int, done chan struct{}) {
	if len(names) == 0 {
		return
	}
	refusedNow := refusedAtStart
	for {
		wait := r.Limits.RecheckNames
		if refusedNow > 0 {
			wait = min(wait, 2*time.Minute)
		}
		select {
		case <-done:
			return
		case <-time.After(wait):
		}
		accepted, refused := r.checkNames(h.id, names)
		r.mu.Lock()
		if r.hosts[h.id] != h {
			r.mu.Unlock()
			return
		}
		kept := refused[:0]
		for _, no := range refused {
			if no.Reason == "dns_failed" && slices.Contains(h.names, no.Name) {
				accepted = append(accepted, no.Name)
				continue
			}
			kept = append(kept, no)
		}
		refused = kept
		for _, name := range h.names {
			if r.named[name] == h {
				delete(r.named, name)
			}
		}
		h.names = accepted
		for _, name := range accepted {
			r.named[name] = h
		}
		r.mu.Unlock()
		refusedNow = len(refused)
		h.send(map[string]any{"type": "names", "names": accepted, "refused": refused})
	}
}

// hostFor is the hub a browser asks for by name: `<id>.<domain>`, or a name of its own.
func (r *Relay) hostFor(name string) *host {
	if strings.HasSuffix(name, r.suffix) {
		if id := strings.TrimSuffix(name, r.suffix); hostIDPattern.MatchString(id) {
			return r.hosts[id]
		}
		return nil
	}
	return r.named[name]
}

// keepAlive drops a socket that stops answering pings.
func (r *Relay) keepAlive(ws *websocket.Conn, done chan struct{}) {
	ticker := time.NewTicker(r.Limits.Ping)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			ctx, cancel := context.WithTimeout(context.Background(), r.Limits.Ping)
			err := ws.Ping(ctx)
			cancel()
			if err != nil {
				ws.CloseNow()
				return
			}
		}
	}
}

func (r *Relay) signedIn(id, nonce, publicKey, signature, token string) bool {
	if !sameSecret(token, r.AccessKey) {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(publicKey)
	if err != nil || len(raw) != ed25519.PublicKeySize || hostID(raw) != id {
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(signature)
	if err != nil {
		return false
	}
	return ed25519.Verify(raw, []byte(signedText(r.Origin, id, nonce)), sig)
}

// device is a browser for hub `id`: it waits, with what it sent so far, until the hub opened its socket.
func (r *Relay) device(conn net.Conn, encrypted bool, name string, buffered []byte) {
	ip, _, _ := net.SplitHostPort(conn.RemoteAddr().String())
	r.mu.Lock()
	h := r.hostFor(name)
	if h == nil || h.devices >= r.Limits.DevicesPerHost || !r.devices.allow(ip) {
		r.mu.Unlock()
		conn.Close()
		return
	}
	h.devices++
	token := randomToken()
	w := &waiting{conn: conn, buffered: buffered}
	w.timer = time.AfterFunc(r.Limits.Accept, func() {
		r.mu.Lock()
		_, still := h.pending[token]
		delete(h.pending, token)
		if still {
			h.devices--
		}
		r.mu.Unlock()
		if still {
			conn.Close()
		}
	})
	h.pending[token] = w
	r.mu.Unlock()
	h.send(map[string]any{"type": "incoming", "token": token, "tls": encrypted, "from": ip})
}

// accept joins a device to the socket its hub opened for it.
func (r *Relay) accept(ws *websocket.Conn, id, token string) {
	r.mu.Lock()
	h := r.hosts[id]
	var w *waiting
	if h != nil {
		w = h.pending[token]
		delete(h.pending, token)
	}
	r.mu.Unlock()
	if w == nil {
		ws.Close(codeOffline, "offline")
		return
	}
	// Taken out of the list above, so this is its owner now, even if the timer fired meanwhile: that finds it
	// gone and leaves it alone.
	w.timer.Stop()
	defer func() {
		r.mu.Lock()
		h.devices--
		r.mu.Unlock()
	}()
	tunnel := websocket.NetConn(context.Background(), ws, websocket.MessageBinary)
	join(w.conn, tunnel, w.buffered)
}

// join passes bytes both ways until either side ends; messages stay under the 64 KiB a hub accepts.
func join(device, tunnel net.Conn, buffered []byte) {
	defer device.Close()
	defer tunnel.Close()
	if len(buffered) > 0 {
		if _, err := writeChunks(tunnel, buffered); err != nil {
			return
		}
	}
	done := make(chan struct{}, 2)
	go func() { _, _ = io.CopyBuffer(chunked{tunnel}, device, make([]byte, 32<<10)); done <- struct{}{} }()
	go func() { _, _ = io.CopyBuffer(device, tunnel, make([]byte, 32<<10)); done <- struct{}{} }()
	<-done
}

type chunked struct{ net.Conn }

func (c chunked) Write(p []byte) (int, error) { return writeChunks(c.Conn, p) }

func writeChunks(c net.Conn, p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		n := min(len(p), 32<<10)
		if _, err := c.Write(p[:n]); err != nil {
			return written, err
		}
		written += n
		p = p[n:]
	}
	return written, nil
}

// sniff reads the start of a connection until read can tell what it is.
func (r *Relay) sniff(conn net.Conn, read func([]byte) (ok, more bool)) ([]byte, bool) {
	buffer := make([]byte, 0, 4096)
	chunk := make([]byte, 4096)
	_ = conn.SetReadDeadline(time.Now().Add(r.Limits.Wait))
	defer conn.SetReadDeadline(time.Time{})
	for len(buffer) < maxSniff {
		n, err := conn.Read(chunk)
		buffer = append(buffer, chunk[:n]...)
		if ok, more := read(buffer); !more {
			return buffer, ok
		}
		if err != nil {
			return nil, false
		}
	}
	return nil, false
}

// admit counts a connection against the limits, in all and of its address; the returned function ends it.
func (r *Relay) admit(conn net.Conn) (func(), bool) {
	ip, _, _ := net.SplitHostPort(conn.RemoteAddr().String())
	r.mu.Lock()
	full := r.draining.Load() || r.connections.Load() >= r.Limits.Connections || r.perIP[ip] >= r.Limits.ConnectionsPerIP
	if !full {
		r.connections.Add(1)
		r.perIP[ip]++
	}
	r.mu.Unlock()
	if full {
		conn.Close()
		return nil, false
	}
	return func() {
		r.mu.Lock()
		r.connections.Add(-1)
		if r.perIP[ip]--; r.perIP[ip] <= 0 {
			delete(r.perIP, ip)
		}
		r.mu.Unlock()
	}, true
}

// TLS takes a connection to port 443.
func (r *Relay) TLS(conn net.Conn) {
	release, ok := r.admit(conn)
	if !ok {
		return
	}
	var name string
	buffered, found := r.sniff(conn, func(b []byte) (bool, bool) {
		n, more := serverName(b)
		name = n
		return n != "", more
	})
	switch {
	case !found:
		conn.Close()
	case name == r.Domain:
		r.api.push(&tracked{Conn: &replayed{Conn: conn, buffered: buffered}, release: release})
		return
	default:
		// Closed there when no hub has that name.
		r.device(&tracked{Conn: conn, release: release}, true, name, buffered)
		return
	}
	release()
}

// HTTP takes a connection to port 80: certificates are checked, or it is sent to https.
func (r *Relay) HTTP(conn net.Conn) {
	release, ok := r.admit(conn)
	if !ok {
		return
	}
	var name string
	buffered, found := r.sniff(conn, func(b []byte) (bool, bool) {
		n, _, more := requestHost(b)
		name = n
		return n != "", more
	})
	switch {
	case !found:
		conn.Close()
	case name == r.Domain:
		r.plain.push(&tracked{Conn: &replayed{Conn: conn, buffered: buffered}, release: release})
		return
	default:
		r.mu.Lock()
		known := r.hostFor(name) != nil
		r.mu.Unlock()
		if known {
			r.device(&tracked{Conn: conn, release: release}, false, name, buffered)
			return
		}
		_, _ = conn.Write([]byte("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
		conn.Close()
	}
	release()
}

// tracked gives its place back once closed.
type tracked struct {
	net.Conn
	release func()
	once    sync.Once
}

func (t *tracked) Close() error {
	t.once.Do(t.release)
	return t.Conn.Close()
}

// Drain tells the hubs to sign in again later; new connections are refused.
func (r *Relay) Drain() {
	r.draining.Store(true)
	r.mu.Lock()
	hosts := make([]*host, 0, len(r.hosts))
	for _, h := range r.hosts {
		hosts = append(hosts, h)
	}
	r.mu.Unlock()
	for _, h := range hosts {
		h.send(map[string]string{"type": "drain"})
	}
}

func (r *Relay) Close() {
	r.api.Close()
	r.plain.Close()
	for _, s := range r.servers {
		_ = s.Close()
	}
	r.mu.Lock()
	for _, h := range r.hosts {
		h.ws.CloseNow()
	}
	r.mu.Unlock()
}

func (r *Relay) Hosts() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.hosts)
}

// limiter allows at most `limit` per key a minute; counts start over each minute and their number is bounded.
type limiter struct {
	mu     sync.Mutex
	limit  int
	minute int64
	counts map[string]int
}

func newLimiter(limit int) *limiter { return &limiter{limit: limit, counts: map[string]int{}} }

func (l *limiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now := time.Now().Unix() / 60; now != l.minute {
		l.minute, l.counts = now, map[string]int{}
	}
	count, seen := l.counts[key]
	if !seen && len(l.counts) >= 65536 {
		return false
	}
	l.counts[key] = count + 1
	return count < l.limit
}

var errUsage = errors.New("usage")
