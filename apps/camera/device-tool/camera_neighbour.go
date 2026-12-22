package main

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"strings"
	"sync"
	"time"
)

// Two devices can hold the same IPv4 address, for example after a router
// restart hands out an address that an air conditioner still uses. The camera
// answers our search, but Windows sends the rest of the conversation to
// whichever device answered the last address resolution. The other device
// refuses it, which looks like a silent camera or a stream that breaks after a
// few seconds.
//
// The guard compares the resolved hardware address with the one Xiaomi reports
// for this camera and asks again until the camera is the one that answered. An
// ordinary camera costs only a look at the Windows table: every request sent
// here delays the media that is waiting for the same radio. A camera behind a
// wireless repeater is seen under the repeater's address and is left alone.
const (
	neighbourKeptAge   = keptSessionAge
	neighbourSettle    = 130 * time.Millisecond // A second reply overwrites the first within this time.
	neighbourRetry     = 40 * time.Millisecond
	neighbourAsks      = 12
	neighbourBlindAsks = 4
)

type neighbourTable interface {
	// cached reads the resolved address without sending anything.
	cached(net.IP) string
	// ask sends one resolution request and returns the first answer.
	ask(net.IP) string
}

type neighbourGuard struct {
	ip       net.IP
	want     string
	table    neighbourTable
	report   func(other string)
	watching time.Duration

	mu       sync.Mutex
	known    bool
	wantSeen bool
	other    string
	reported bool

	settled   chan struct{}
	quit      chan struct{}
	done      chan struct{}
	closeOnce sync.Once
}

func newNeighbourGuard(ip net.IP, want string, known bool, table neighbourTable, report func(string)) *neighbourGuard {
	if want == "" || ip.To4() == nil {
		return nil
	}
	return &neighbourGuard{ip: ip.To4(), want: want, known: known, table: table, report: report,
		watching: 100 * time.Millisecond,
		settled:  make(chan struct{}), quit: make(chan struct{}), done: make(chan struct{})}
}

// Repeaters and phones with a private address use locally administered
// hardware addresses. Only a manufacturer's address proves a second device.
func manufacturerMAC(mac string) bool {
	address, err := net.ParseMAC(mac)
	return err == nil && len(address) == 6 && address[0]&3 == 0
}

func (g *neighbourGuard) note(mac string) {
	if mac != g.want && !manufacturerMAC(mac) {
		return
	}
	g.mu.Lock()
	if mac == g.want {
		g.wantSeen = true
	} else {
		g.other = mac
	}
	other := g.other
	tell := g.wantSeen && other != "" && !g.reported
	if tell {
		g.reported = true
	}
	g.mu.Unlock()
	if tell && g.report != nil {
		g.report(other)
	}
}

// shared reports whether the address is known to have a second user.
func (g *neighbourGuard) shared() bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.known || (g.wantSeen && g.other != "")
}

func (g *neighbourGuard) pause(wait time.Duration) bool {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-g.quit:
		return false
	}
}

func (g *neighbourGuard) steer() bool {
	for range neighbourAsks {
		if g.table.cached(g.ip) == g.want {
			return true
		}
		g.note(g.table.ask(g.ip))
		if g.table.cached(g.ip) == g.want {
			return true
		}
		if !g.pause(neighbourRetry) {
			return false
		}
	}
	return false
}

// look reads the table and reports whether the entry needs attention: another
// manufacturer's device holds the address, now or according to the last session.
func (g *neighbourGuard) look() bool {
	mac := g.table.cached(g.ip)
	g.note(mac)
	return mac != g.want && (g.shared() || manufacturerMAC(mac))
}

func (g *neighbourGuard) run() {
	defer close(g.done)
	blind := neighbourBlindAsks
	attend := func() bool {
		if !g.shared() {
			// The camera itself has not been seen yet, so nothing proves that
			// two devices are here. Ask a few times and then leave it alone.
			if blind == 0 {
				return false
			}
			blind--
			g.note(g.table.ask(g.ip))
			return g.shared() && g.steer()
		}
		return g.steer()
	}
	for range neighbourBlindAsks {
		if !g.look() || attend() && (!g.pause(neighbourSettle) || g.table.cached(g.ip) == g.want) {
			break
		}
	}
	close(g.settled)
	for {
		wait := 5 * g.watching
		if g.shared() {
			wait = g.watching
		}
		if !g.pause(wait) {
			return
		}
		// Do not flood the network when the camera itself has gone away.
		if g.look() && !attend() && !g.pause(20*g.watching) {
			return
		}
	}
}

// begin starts watching and gives an address with two users a moment to settle
// on the camera. For an ordinary camera it returns at once.
func (g *neighbourGuard) begin(ctx context.Context) {
	if g == nil {
		return
	}
	go g.run()
	rest := time.NewTimer(2 * time.Second)
	defer rest.Stop()
	select {
	case <-g.settled:
	case <-ctx.Done():
	case <-rest.C:
	}
}

func (g *neighbourGuard) close() {
	if g != nil {
		g.closeOnce.Do(func() { close(g.quit) })
	}
}

// issue names the second device as the reason when a camera could not be reached.
func (g *neighbourGuard) issue(code string) string {
	if g == nil || (code != "transport" && code != "timedOut") {
		return code
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.wantSeen && g.other != "" {
		return "addressConflict"
	}
	return code
}

// transport avoids TCP on an address with two users: one packet that reaches
// the other device makes it reset the connection, while a lost datagram is
// simply sent again.
func (g *neighbourGuard) transport(selected string) string {
	if g.shared() {
		return "udp"
	}
	return selected
}

type neighbourNote struct {
	Host  string `json:"host"`
	Other string `json:"other"`
}

// guardCamera watches the address this process is about to use. A conflict is
// remembered for a while, so the next process avoids TCP from the start.
func guardCamera(ctx context.Context, account *accountSession, ip net.IP, mac string) *neighbourGuard {
	path := account.keeper.path("neighbour", account.profile, account.did)
	host := ip.String()
	var kept neighbourNote
	known := account.keeper.read(path, neighbourKeptAge, &kept) && kept.Host == host
	guard := newNeighbourGuard(ip, strings.ToLower(mac), known, systemNeighbours{}, func(other string) {
		note := neighbourNote{host, other}
		account.keeper.write(path, note)
		_ = json.NewEncoder(os.Stderr).Encode(map[string]neighbourNote{"addressConflict": note})
	})
	guard.begin(ctx)
	return guard
}
