//go:build !no_codex && !no_claudecode

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"time"

	"github.com/chenhg5/cc-connect/agent/collaboration"
	"github.com/chenhg5/cc-connect/core"
)

func runBridgeInventory() bool {
	if len(os.Args) < 2 || os.Args[1] != "inventory" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	catalog, err := collaboration.ScanNativeHistory(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	agents := core.ListRegisteredAgents()
	platforms := core.ListRegisteredPlatforms()
	sort.Strings(agents)
	sort.Strings(platforms)
	commands := map[string][]string{"codex": {"codex"}, "claudecode": {"claude"}, "cursor": {"cursor-agent", "agent"}, "gemini": {"gemini"}, "opencode": {"opencode"}, "copilot": {"copilot"}, "pi": {"pi"}, "kimi": {"kimi"}, "iflow": {"iflow"}, "qoder": {"qodercli"}, "antigravity": {"agy", "antigravity"}, "reasonix": {"reasonix"}, "tmux": {"tmux"}, "acp": {"dsh"}}
	detected := make(map[string]string)
	for name, candidates := range commands {
		for _, candidate := range candidates {
			if path, err := exec.LookPath(candidate); err == nil {
				detected[name] = path
				break
			}
		}
	}
	output := struct {
		Agents    []string                    `json:"agent_adapters"`
		Platforms []string                    `json:"chat_adapters"`
		Detected  map[string]string           `json:"detected_executables"`
		Catalog   collaboration.NativeCatalog `json:"history"`
	}{agents, platforms, detected, catalog}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(output); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	return true
}
