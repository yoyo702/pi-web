package main

import (
	"context"
	"net"
	"strings"
	"sync"
	"testing"

	"golang.org/x/net/dns/dnsmessage"
)

// fakeDNS answers TXT questions from `records` (name without the final dot); other names do not exist.
type fakeDNS struct {
	mu      sync.Mutex
	records map[string][]string
	failing bool
}

func (f *fakeDNS) set(name string, values ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.records[name] = values
}

func startDNS(t *testing.T) (*fakeDNS, *net.Resolver) {
	t.Helper()
	f := &fakeDNS{records: map[string][]string{}}
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		buffer := make([]byte, 1500)
		for {
			n, from, err := conn.ReadFrom(buffer)
			if err != nil {
				return
			}
			var parser dnsmessage.Parser
			header, err := parser.Start(buffer[:n])
			if err != nil {
				continue
			}
			question, err := parser.Question()
			if err != nil {
				continue
			}
			name := strings.TrimSuffix(question.Name.String(), ".")
			f.mu.Lock()
			values, found := f.records[strings.ToLower(name)]
			failing := f.failing
			f.mu.Unlock()
			reply := dnsmessage.Header{ID: header.ID, Response: true, Authoritative: true, RCode: dnsmessage.RCodeSuccess}
			if failing {
				reply.RCode = dnsmessage.RCodeServerFailure
			} else if !found {
				reply.RCode = dnsmessage.RCodeNameError
			}
			builder := dnsmessage.NewBuilder(nil, reply)
			builder.EnableCompression()
			_ = builder.StartQuestions()
			_ = builder.Question(question)
			_ = builder.StartAnswers()
			if found && !failing && question.Type == dnsmessage.TypeTXT {
				for _, value := range values {
					_ = builder.TXTResource(dnsmessage.ResourceHeader{Name: question.Name, Class: dnsmessage.ClassINET, TTL: 1}, dnsmessage.TXTResource{TXT: []string{value}})
				}
			}
			answer, _ := builder.Finish()
			_, _ = conn.WriteTo(answer, from)
		}
	}()
	address := conn.LocalAddr().String()
	return f, &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "udp", address)
	}}
}

func TestOwnNamesNeedTheirDNS(t *testing.T) {
	dns, resolver := startDNS(t)
	r := &Relay{Domain: "relay.test", Limits: DefaultLimits, Resolver: resolver}
	r.Start()
	defer r.Close()
	id, other := strings.Repeat("a", 26), strings.Repeat("b", 26)
	dns.set("_tianforge.hub.example.com", "v=something-else", "tianforge-hub="+id)
	dns.set("_tianforge.theirs.example.com", "tianforge-hub="+other)
	accepted, refused := r.checkNames(id, []string{"Hub.Example.com.", "theirs.example.com", "missing.example.com", "hub.example.com"})
	if strings.Join(accepted, ",") != "hub.example.com" {
		t.Fatalf("accepted %v %v", accepted, refused)
	}
	_, more := r.checkNames(id, []string{"x.relay.test", "relay.test", "bad name"})
	reasons := map[string]string{}
	for _, no := range append(refused, more...) {
		reasons[no.Name] = no.Reason
	}
	want := map[string]string{"theirs.example.com": "other_hub", "missing.example.com": "no_record", "x.relay.test": "relay_name", "relay.test": "relay_name", "bad name": "invalid"}
	for name, reason := range want {
		if reasons[name] != reason {
			t.Fatalf("%s: %q, want %q (%v)", name, reasons[name], reason, refused)
		}
	}
	dns.mu.Lock()
	dns.failing = true
	dns.mu.Unlock()
	if _, refused := r.checkNames(id, []string{"hub.example.com"}); len(refused) != 1 || refused[0].Reason != "dns_failed" {
		t.Fatalf("a failing DNS: %v", refused)
	}
	var many []string
	for _, n := range []string{"a", "b", "c", "d", "e"} {
		many = append(many, n+".example.com")
	}
	if _, refused := r.checkNames(id, many); refused[len(refused)-1].Reason != "too_many" {
		t.Fatalf("five names: %v", refused)
	}
}
