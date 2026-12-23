// Copied into CLIProxyAPI's internal/auth/codex on Android only.
package codex

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"
)

// A lookup can briefly return EAI_NODATA after the browser hands control
// back to Android. Retry only the dial, never a request carrying a single-use
// code. Keep the configured proxy dialer, system DNS and TLS policy intact.
func axiomCodexClient(client *http.Client) *http.Client {
	base := client.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	t, ok := base.(*http.Transport)
	if !ok || t.DialContext == nil {
		return client
	}
	transport := t.Clone()
	transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		return axiomDial(ctx, t.DialContext, network, addr, 750*time.Millisecond, 2*time.Second, 5*time.Second)
	}
	client.Transport = transport
	return client
}

func axiomDial(ctx context.Context, dial func(context.Context, string, string) (net.Conn, error), network, addr string, delays ...time.Duration) (net.Conn, error) {
	for attempt := 0; ; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		conn, err := dial(ctx, network, addr)
		var dns *net.DNSError
		if attempt == len(delays) || !errors.As(err, &dns) {
			return conn, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delays[attempt]):
		}
	}
}
