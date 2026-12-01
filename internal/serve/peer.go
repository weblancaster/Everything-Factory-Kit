//go:build !windows

package serve

import (
	"net"
	"net/netip"
)

// allowedPeerPrefixes are the client addresses efk serve accepts without --allow-public:
// loopback, RFC 1918, link-local, IPv6 ULA and CGNAT (which Tailscale uses; 100.64.0.0/10 is
// generic carrier-grade NAT space, not exclusively Tailscale).
var allowedPeerPrefixes = []netip.Prefix{
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
}

// PeerAllowed reports whether the client address ip (a bare IP, IPv6 zone and IPv4-mapped form
// allowed) is local, LAN, link-local, ULA, CGNAT/Tailscale, or an IPv6 address inside one of own
// (this host's active interface prefixes). own is never applied to IPv4: a host on a public
// IPv4 /20 must not admit the rest of that /20.
func PeerAllowed(ip string, own []netip.Prefix) bool {
	a, err := netip.ParseAddr(ip)
	if err != nil {
		return false
	}
	a = a.WithZone("").Unmap()
	for _, p := range allowedPeerPrefixes {
		if p.Contains(a) {
			return true
		}
	}
	if !a.Is6() {
		return false
	}
	for _, p := range own {
		if p.Addr().Unmap().Is6() && p.Contains(a) {
			return true
		}
	}
	return false
}

// InterfacePrefixes lists the host's active interface address prefixes.
func InterfacePrefixes() []netip.Prefix {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []netip.Prefix
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			if p, ok := netip.AddrFromSlice(n.IP); ok {
				ones, _ := n.Mask.Size()
				if p.Is4In6() {
					p = p.Unmap()
					ones = max(ones-96, 0)
				}
				out = append(out, netip.PrefixFrom(p, ones).Masked())
			}
		}
	}
	return out
}
