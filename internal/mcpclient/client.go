// Package mcpclient lets kernel effect executors call tools on an MCP server (e.g. a broker's
// order tool from a kit entry's kernel_mcp). Workers never use it: their MCP servers are wired
// into the harness run (internal/kit). Secrets the server needs (OAuth tokens) come from the
// caller's SecretSource and are passed only in the server process's environment.
package mcpclient

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/weblancaster/Everything-Factory-Kit/internal/efkerr"
	"github.com/weblancaster/Everything-Factory-Kit/internal/harness"
)

// Version is reported to servers as the client version.
const Version = "efk-kernel/1"

// Session is an open connection to one MCP server.
type Session struct{ s *mcp.ClientSession }

// Connect starts server (argv exec'd directly, no shell) with exactly env (KEY=VALUE; the
// caller's process env is NOT inherited) and completes the MCP handshake.
func Connect(ctx context.Context, server harness.MCPServer, env []string) (*Session, error) {
	cmd := exec.Command(server.Command, server.Args...)
	cmd.Env = append([]string{}, env...)
	for k, v := range server.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	return connect(ctx, &mcp.CommandTransport{Command: cmd})
}

func connect(ctx context.Context, t mcp.Transport) (*Session, error) {
	c := mcp.NewClient(&mcp.Implementation{Name: "efk", Version: Version}, nil)
	s, err := c.Connect(ctx, t, nil)
	if err != nil {
		return nil, efkerr.New("MCP_CONNECT_FAILED", err.Error())
	}
	return &Session{s: s}, nil
}

// Tools lists the server's tool names.
func (s *Session) Tools(ctx context.Context) ([]string, error) {
	var out []string
	for t, err := range s.s.Tools(ctx, nil) {
		if err != nil {
			return nil, efkerr.New("MCP_CALL_FAILED", err.Error())
		}
		out = append(out, t.Name)
	}
	return out, nil
}

// Call invokes tool with args. It returns the structured result when the server sends one,
// else the concatenated text content as a JSON string. A tool-reported error is MCP_TOOL_ERROR.
func (s *Session) Call(ctx context.Context, tool string, args any) (json.RawMessage, error) {
	res, err := s.s.CallTool(ctx, &mcp.CallToolParams{Name: tool, Arguments: args})
	if err != nil {
		return nil, efkerr.New("MCP_CALL_FAILED", fmt.Sprintf("%s: %v", tool, err))
	}
	var text []string
	for _, c := range res.Content {
		if tc, ok := c.(*mcp.TextContent); ok {
			text = append(text, tc.Text)
		}
	}
	if res.IsError {
		return nil, efkerr.New("MCP_TOOL_ERROR", fmt.Sprintf("%s: %s", tool, strings.Join(text, " ")))
	}
	if res.StructuredContent != nil {
		return json.Marshal(res.StructuredContent)
	}
	return json.Marshal(strings.Join(text, "\n"))
}

// Close ends the session and stops the server.
func (s *Session) Close() error { return s.s.Close() }
