package codex

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAndroidDNSRetryBeforePOST(t *testing.T) {
	var posts, dials atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Host != "test.invalid" {
			t.Error("request changed")
		}
		posts.Add(1)
		w.WriteHeader(401)
	}))
	defer srv.Close()
	transport := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != "test.invalid:80" {
			t.Errorf("unexpected target %s", addr)
		}
		if dials.Add(1) == 1 {
			return nil, fmt.Errorf("dial tcp: %w", &net.DNSError{IsNotFound: true, Err: "no such host"})
		}
		return new(net.Dialer).DialContext(ctx, network, srv.Listener.Addr().String())
	}}
	client := axiomCodexClient(&http.Client{Transport: transport})
	res, err := client.Post("http://test.invalid/oauth/token", "application/x-www-form-urlencoded", strings.NewReader("fixture=1"))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 401 || dials.Load() != 2 || posts.Load() != 1 || client.Transport == transport {
		t.Fatal("expected two dials, a private transport and exactly one POST")
	}
}

func TestAndroidDNSBound(t *testing.T) {
	for _, tc := range []struct {
		err   error
		calls int
	}{
		{&net.DNSError{Err: "no such host"}, 3},
		{errors.New("connection refused"), 1},
	} {
		calls := 0
		dial := func(context.Context, string, string) (net.Conn, error) {
			calls++
			return nil, tc.err
		}
		_, err := axiomDial(context.Background(), dial, "tcp", "", 0, 0)
		if err != tc.err || calls != tc.calls {
			t.Fatalf("%d attempts: %v", calls, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, err := axiomDial(ctx, func(context.Context, string, string) (net.Conn, error) {
		cancel()
		return nil, &net.DNSError{Err: "timeout"}
	}, "tcp", "", time.Minute)
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
