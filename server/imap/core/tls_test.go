package factory

import (
	"bufio"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

func testTLSConfig(t *testing.T) *tls.Config {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
}

func (c *imapClient) refused(command, want string) {
	c.t.Helper()
	c.conn.SetDeadline(time.Now().Add(20 * time.Second))
	if _, err := fmt.Fprintf(c.conn, "%s\r\n", command); err != nil {
		c.t.Fatal(err)
	}
	line, err := c.r.ReadString('\n')
	if err != nil || !strings.Contains(line, want) {
		c.t.Fatalf("%s: %q, %v; want %s", command, line, err, want)
	}
}

func TestLoginNeedsTLSWhenConfigured(t *testing.T) {
	cfg := testTLSConfig(t)
	addr, _ := serve(t, TLSOptions(cfg)...)
	c, greeting := connect(t, addr)
	if !strings.Contains(greeting, "LOGINDISABLED") || !strings.Contains(greeting, "STARTTLS") {
		t.Fatalf("greeting = %q, want LOGINDISABLED and STARTTLS", greeting)
	}
	c.refused("x1 LOGIN "+testUser+" pw", "x1 NO [PRIVACYREQUIRED]")

	c.ok("STARTTLS")
	upgraded := tls.Client(c.conn, &tls.Config{InsecureSkipVerify: true})
	c.conn, c.r = upgraded, bufio.NewReader(upgraded)
	c.ok("LOGIN " + testUser + " pw")
}

func TestLoginOverImplicitTLS(t *testing.T) {
	cfg := testTLSConfig(t)
	addr, _ := serveOn(t, func(ln net.Listener) net.Listener { return tls.NewListener(ln, cfg) }, TLSOptions(cfg)...)
	conn, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true})
	if err != nil {
		t.Fatal(err)
	}
	c, greeting := client(t, conn)
	if strings.Contains(greeting, "LOGINDISABLED") {
		t.Fatalf("greeting = %q", greeting)
	}
	c.ok("LOGIN " + testUser + " pw")
}

func TestPlainLoginWithoutTLS(t *testing.T) {
	addr, _ := serve(t)
	c, _ := connect(t, addr)
	c.ok("LOGIN " + testUser + " pw")
}
