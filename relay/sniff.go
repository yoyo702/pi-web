package main

import (
	"bytes"
	"encoding/binary"
	"net"
	"regexp"
	"strings"
	"sync"
)

var validName = regexp.MustCompile(`^[a-z0-9.-]{1,253}$`)

// serverName reads the name a TLS ClientHello asks for. more is true while the bytes do not yet hold the whole
// hello; an empty name with more false means it is no ClientHello or it names nothing.
func serverName(b []byte) (name string, more bool) {
	if len(b) < 5 {
		return "", true
	}
	if b[0] != 0x16 {
		return "", false
	}
	// The hello may span records: join their payloads.
	var hello []byte
	at := 0
	for at+5 <= len(b) && b[at] == 0x16 {
		length := int(binary.BigEndian.Uint16(b[at+3:]))
		if at+5+length > len(b) {
			break
		}
		hello = append(hello, b[at+5:at+5+length]...)
		at += 5 + length
		if len(hello) >= 4 {
			if hello[0] != 0x01 {
				return "", false
			}
			need := 4 + (int(hello[1])<<16 | int(hello[2])<<8 | int(hello[3]))
			if len(hello) >= need {
				return nameIn(hello[4:need]), false
			}
		}
		if len(hello) > 64<<10 {
			return "", false
		}
	}
	if at < len(b) && b[at] != 0x16 {
		return "", false
	}
	return "", true
}

func nameIn(h []byte) (name string) {
	defer func() {
		if recover() != nil {
			name = ""
		}
	}()
	at := 2 + 32
	at += 1 + int(h[at])
	at += 2 + int(binary.BigEndian.Uint16(h[at:]))
	at += 1 + int(h[at])
	end := at + 2 + int(binary.BigEndian.Uint16(h[at:]))
	at += 2
	for at+4 <= end {
		kind, length := binary.BigEndian.Uint16(h[at:]), int(binary.BigEndian.Uint16(h[at+2:]))
		if kind == 0 {
			list := h[at+4 : at+4+length]
			if list[2] != 0 {
				return ""
			}
			n := strings.ToLower(string(list[5 : 5+int(binary.BigEndian.Uint16(list[3:]))]))
			if validName.MatchString(n) {
				return n
			}
			return ""
		}
		at += 4 + length
	}
	return ""
}

// requestHost reads the host and path of a plain HTTP request (port 80, where certificates are checked) once
// its head is there.
func requestHost(b []byte) (host, path string, more bool) {
	end := bytes.Index(b, []byte("\r\n\r\n"))
	if end < 0 {
		return "", "", len(b) <= 8192
	}
	lines := strings.Split(string(b[:end]), "\r\n")
	if parts := strings.Split(lines[0], " "); len(parts) > 1 {
		path = parts[1]
	}
	for _, line := range lines[1:] {
		key, value, ok := strings.Cut(line, ":")
		if !ok || !strings.EqualFold(strings.TrimSpace(key), "host") {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(value))
		if h, _, err := net.SplitHostPort(name); err == nil {
			name = h
		}
		if validName.MatchString(name) {
			return name, path, false
		}
		return "", "", false
	}
	return "", "", false
}

// replayed is a connection that first gives back what was already read of it.
type replayed struct {
	net.Conn
	buffered []byte
}

func (c *replayed) Read(p []byte) (int, error) {
	if len(c.buffered) > 0 {
		n := copy(p, c.buffered)
		c.buffered = c.buffered[n:]
		return n, nil
	}
	return c.Conn.Read(p)
}

// queue is a listener fed with connections by hand, for the relay's own HTTP servers.
type queue struct {
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func newQueue() *queue { return &queue{conns: make(chan net.Conn), done: make(chan struct{})} }

func (q *queue) Accept() (net.Conn, error) {
	select {
	case c := <-q.conns:
		return c, nil
	case <-q.done:
		return nil, net.ErrClosed
	}
}

func (q *queue) push(c net.Conn) {
	select {
	case q.conns <- c:
	case <-q.done:
		c.Close()
	}
}

func (q *queue) Close() error {
	q.once.Do(func() { close(q.done) })
	return nil
}

func (q *queue) Addr() net.Addr { return &net.TCPAddr{} }
