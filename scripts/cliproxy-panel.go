// Compiled into the pinned CLIProxyAPI internal/api package by cliproxy.mjs.
package api

import (
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

//go:embed axiom-management.html
var axiomPanel []byte

func (s *Server) axiomPanelRoutes() {
	// A second tap while Android is still opening the first tab must not
	// invalidate its pending login. Keep at most four single-use handoffs.
	type pending struct {
		ticket, key string
		until       time.Time
	}
	var mu sync.Mutex
	var tickets [4]pending
	var next int
	s.engine.GET("/management.html", func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Header("Referrer-Policy", "no-referrer")
		c.Header("X-Frame-Options", "DENY")
		c.Data(http.StatusOK, "text/html; charset=utf-8", axiomPanel)
	})
	// Only the app, already authenticated to the management API, can issue
	// a ticket. Never put its bearer key in URLs, process args or app IPC.
	s.engine.POST("/axiom/panel", s.managementAvailabilityMiddleware(), s.mgmt.Middleware(), func(c *gin.Context) {
		bearer, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
		if !ok || bearer == "" {
			c.AbortWithStatus(http.StatusUnauthorized)
			return
		}
		var id [32]byte
		rand.Read(id[:])
		value := hex.EncodeToString(id[:])
		mu.Lock()
		tickets[next] = pending{value, bearer, time.Now().Add(time.Minute)}
		next = (next + 1) % len(tickets)
		mu.Unlock()
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, gin.H{"ticket": value})
	})
	s.engine.POST("/axiom/exchange", func(c *gin.Context) {
		if !strings.HasPrefix(c.Request.Host, "127.0.0.1:") || c.GetHeader("Origin") != "http://"+c.Request.Host {
			c.AbortWithStatus(http.StatusForbidden)
			return
		}
		ticket := c.GetHeader("X-Axiom-Ticket")
		var bearer string
		mu.Lock()
		for i, p := range tickets {
			if p.ticket == ticket && time.Now().Before(p.until) {
				bearer = p.key
				tickets[i] = pending{}
				break
			}
		}
		mu.Unlock()
		if bearer == "" {
			c.AbortWithStatus(http.StatusUnauthorized)
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, gin.H{"key": bearer})
	})
}
