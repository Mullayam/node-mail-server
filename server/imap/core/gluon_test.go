package factory

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ProtonMail/gluon"

	"imap/internal/directorykind"
	"imap/internal/quota"
	"imap/internal/storage"
)

const (
	testUser    = "user@example.com"
	testMessage = "From: a@example.com\r\nTo: user@example.com\r\nSubject: hi\r\nMessage-Id: <1@example.com>\r\n\r\nhello\r\n"
)

type imapClient struct {
	t    *testing.T
	conn net.Conn
	r    *bufio.Reader
	tag  int
}

func (c *imapClient) ok(command string) string {
	c.t.Helper()
	c.tag++
	tag := fmt.Sprintf("a%d", c.tag)
	c.conn.SetDeadline(time.Now().Add(20 * time.Second))
	if _, err := fmt.Fprintf(c.conn, "%s %s\r\n", tag, command); err != nil {
		c.t.Fatal(err)
	}
	var out strings.Builder
	for {
		line, err := c.r.ReadString('\n')
		if err != nil {
			c.t.Fatalf("%s: %v", command, err)
		}
		out.WriteString(line)
		if strings.HasPrefix(line, tag+" ") {
			if !strings.HasPrefix(line, tag+" OK") {
				c.t.Fatalf("%s: %s", command, line)
			}
			return out.String()
		}
	}
}

func client(t *testing.T, conn net.Conn) (*imapClient, string) {
	t.Helper()
	c := &imapClient{t: t, conn: conn, r: bufio.NewReader(conn)}
	t.Cleanup(func() { c.conn.Close() })
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	greeting, err := c.r.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return c, greeting
}

func connect(t *testing.T, addr string) (*imapClient, string) {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	return client(t, conn)
}

func startServer(t *testing.T) (*imapClient, storage.Engine) {
	t.Helper()
	addr, engine := serve(t)
	c, _ := connect(t, addr)
	c.ok("LOGIN " + testUser + " pw")
	c.ok("SELECT INBOX")
	return c, engine
}

func serve(t *testing.T, opts ...gluon.Option) (string, storage.Engine) {
	t.Helper()
	return serveOn(t, func(ln net.Listener) net.Listener { return ln }, opts...)
}

func serveOn(t *testing.T, wrap func(net.Listener) net.Listener, opts ...gluon.Option) (string, storage.Engine) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	root := t.TempDir()

	usersFile := filepath.Join(root, "users.xml")
	users := `<users><domain name="example.com" imap="true"><user id="user" password="pw"/></domain></users>`
	if err := os.WriteFile(usersFile, []byte(users), 0o600); err != nil {
		t.Fatal(err)
	}
	dir, err := directorykind.Open("file", map[string]string{"source": usersFile})
	if err != nil {
		t.Fatal(err)
	}
	if err := dir.Load(ctx); err != nil {
		t.Fatal(err)
	}
	engine, err := storage.Open("pebble", map[string]string{"path": filepath.Join(root, "mail")})
	if err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(root, "gluon")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	server, err := gluon.New(append(opts, gluon.WithDataDir(data), gluon.WithDatabaseDir(data), gluon.WithIdleBulkTime(0))...)
	if err != nil {
		t.Fatal(err)
	}
	cf, err := NewConnectorFactory(server, dir, engine, quota.NewManager(quota.Limit{}, engine), data)
	if err != nil {
		t.Fatal(err)
	}
	if err := cf.InitializeUsers(ctx); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln = wrap(ln)
	if err := server.Serve(ctx, ln); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		closeCtx, done := context.WithTimeout(context.Background(), 10*time.Second)
		defer done()
		if err := server.Close(closeCtx); err != nil {
			t.Errorf("close gluon: %v", err)
		}
		cancel()
		ln.Close()
		cf.Close()
		engine.Close()
		dir.Close()
	})

	if _, err := cf.Deliver(ctx, testUser, "INBOX", []byte(testMessage)); err != nil {
		t.Fatal(err)
	}
	return ln.Addr().String(), engine
}

func storedInbox(t *testing.T, engine storage.Engine) []storage.Message {
	t.Helper()
	ctx := context.Background()
	boxes, err := engine.ListMailboxes(ctx, testUser)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range boxes {
		if len(m.Name) == 1 && m.Name[0] == "INBOX" {
			msgs, err := engine.ListMessages(ctx, testUser, m.ID)
			if err != nil {
				t.Fatal(err)
			}
			return msgs
		}
	}
	t.Fatal("no INBOX")
	return nil
}

func TestReAddKeepsStoredMessage(t *testing.T) {
	for _, command := range []string{"COPY 1 INBOX", "MOVE 1 INBOX"} {
		t.Run(command, func(t *testing.T) {
			c, engine := startServer(t)
			c.ok(command)

			msgs := storedInbox(t, engine)
			if len(msgs) != 1 {
				t.Fatalf("stored messages = %+v, want 1", msgs)
			}
			body, err := engine.GetMessage(context.Background(), testUser, msgs[0].ID)
			if err != nil || !strings.Contains(string(body), "hello") {
				t.Fatalf("body = %q, %v", body, err)
			}
		})
	}
}

func TestExpungeStillDeletesStoredMessage(t *testing.T) {
	c, engine := startServer(t)
	c.ok(`STORE 1 +FLAGS (\Deleted)`)
	c.ok("EXPUNGE")
	if msgs := storedInbox(t, engine); len(msgs) != 0 {
		t.Fatalf("stored messages = %+v, want none", msgs)
	}
}

func TestOtherFlagsAreStored(t *testing.T) {
	c, engine := startServer(t)
	has := func(flag string) bool {
		return slices.ContainsFunc(storedInbox(t, engine)[0].Flags, func(f string) bool { return strings.EqualFold(f, flag) })
	}

	c.ok(`STORE 1 +FLAGS (\Answered $Important \Deleted)`)
	if !has(`\Answered`) || !has("$Important") {
		t.Fatalf("flags = %v, want \\Answered and $Important", storedInbox(t, engine)[0].Flags)
	}
	if has(`\Deleted`) {
		t.Fatal(`\Deleted belongs to one mailbox and must not be stored with the message`)
	}

	c.ok(`STORE 1 -FLAGS (\Answered)`)
	if has(`\Answered`) || !has("$Important") {
		t.Fatalf("flags = %v, want only $Important", storedInbox(t, engine)[0].Flags)
	}

	c.ok(`STORE 1 FLAGS (\Draft)`)
	if !has(`\Draft`) || has("$Important") {
		t.Fatalf("flags = %v, want only \\Draft", storedInbox(t, engine)[0].Flags)
	}
}
