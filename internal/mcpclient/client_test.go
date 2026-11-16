package mcpclient

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
)

type quoteIn struct {
	Symbol string `json:"symbol"`
}
type quoteOut struct {
	Symbol string  `json:"symbol"`
	Price  float64 `json:"price"`
}

func fixtureServer() *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, nil)
	mcp.AddTool(s, &mcp.Tool{Name: "market.quotes", Description: "quote"}, func(_ context.Context, _ *mcp.CallToolRequest, in quoteIn) (*mcp.CallToolResult, quoteOut, error) {
		if in.Symbol == "BAD" {
			return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: "unknown symbol"}}}, quoteOut{}, nil
		}
		return nil, quoteOut{Symbol: in.Symbol, Price: 101.5}, nil
	})
	mcp.AddTool(s, &mcp.Tool{Name: "env.secret", Description: "echo env"}, func(_ context.Context, _ *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: os.Getenv("BROKER_TOKEN") + "|" + os.Getenv("HOME")}}}, nil, nil
	})
	return s
}

// TestMain doubles as a stdio MCP server when re-exec'd with EFK_MCP_FIXTURE=1.
func TestMain(m *testing.M) {
	if os.Getenv("EFK_MCP_FIXTURE") == "1" {
		_ = fixtureServer().Run(context.Background(), &mcp.StdioTransport{})
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestInMemory(t *testing.T) {
	ctx := context.Background()
	ct, st := mcp.NewInMemoryTransports()
	go func() { _ = fixtureServer().Run(ctx, st) }()
	s, err := connect(ctx, ct)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	tools, err := s.Tools(ctx)
	if err != nil || strings.Join(tools, ",") != "env.secret,market.quotes" {
		t.Fatal(tools, err)
	}
	out, err := s.Call(ctx, "market.quotes", map[string]any{"symbol": "AAPL"})
	if err != nil || string(out) != `{"price":101.5,"symbol":"AAPL"}` {
		t.Fatal(string(out), err)
	}
	if _, err := s.Call(ctx, "market.quotes", map[string]any{"symbol": "BAD"}); err == nil || !strings.Contains(err.Error(), "MCP_TOOL_ERROR") {
		t.Fatal(err)
	}
	if _, err := s.Call(ctx, "nope", nil); err == nil {
		t.Fatal("unknown tool accepted")
	}
}

// Over real stdio: the server gets only the env the kernel passes (secret from SecretSource),
// not the parent's environment.
func TestStdioEnvIsExplicit(t *testing.T) {
	t.Setenv("HOME", "/parent-home-must-not-leak")
	ctx := context.Background()
	exe, _ := os.Executable()
	s, err := Connect(ctx, harness.MCPServer{Name: "fixture", Command: exe, Args: []string{"-test.run=^$"}, Env: map[string]string{"EFK_MCP_FIXTURE": "1"}},
		[]string{"BROKER_TOKEN=tok-from-secret-source"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	out, err := s.Call(ctx, "env.secret", map[string]any{})
	if err != nil || string(out) != `"tok-from-secret-source|"` {
		t.Fatal(string(out), err)
	}
}

func TestConnectFails(t *testing.T) {
	if _, err := Connect(context.Background(), harness.MCPServer{Command: "/nonexistent/mcp"}, nil); err == nil || !strings.Contains(err.Error(), "MCP_CONNECT_FAILED") {
		t.Fatal(err)
	}
}
