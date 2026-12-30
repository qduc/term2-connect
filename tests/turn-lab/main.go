package main

import (
	"fmt"
	"github.com/pion/logging"
	"github.com/pion/turn/v4"
	"io"
	"net"
	"os"
	"time"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}
func main() {
	addr := "127.0.0.1"
	port := ":0"
	lifetime := 50 * time.Second
	if os.Getenv("LAB_NETNS") == "1" {
		// TEST-NET-3 exists only inside the isolated WAN fixture.
		addr, port, lifetime = "203.0.113.10", ":3478", 930*time.Second
	}
	secret := os.Getenv("LAB_SECRET")
	if len(secret) < 32 {
		panic("secret required")
	}
	u, e := net.ListenPacket("udp4", addr+port)
	check(e)
	t, e := net.Listen("tcp4", addr+port)
	check(e)
	factory := logging.NewDefaultLoggerFactory()
	factory.Writer = io.Discard
	gen := &turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP(addr), Address: addr}
	permit := func(_ net.Addr, peer net.IP) bool { return peer.Equal(net.ParseIP(addr)) }
	s, e := turn.NewServer(turn.ServerConfig{
		Realm:             "test.invalid",
		LoggerFactory:     factory,
		AuthHandler:       turn.LongTermTURNRESTAuthHandler(secret, factory.NewLogger("rest")),
		PacketConnConfigs: []turn.PacketConnConfig{{PacketConn: u, RelayAddressGenerator: gen, PermissionHandler: permit}},
		ListenerConfigs:   []turn.ListenerConfig{{Listener: t, RelayAddressGenerator: gen, PermissionHandler: permit}},
	})
	check(e)
	defer s.Close()
	fmt.Println(u.LocalAddr(), t.Addr())
	done := make(chan struct{})
	go func() { io.Copy(io.Discard, os.Stdin); close(done) }()
	select {
	case <-done:
	case <-time.After(lifetime):
	}
}
