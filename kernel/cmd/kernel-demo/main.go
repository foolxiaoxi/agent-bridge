// kernel-demo exercises durable orchestration without model credentials or project writes.
package main

import (
	kernel "agentbridge.local/kernel"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
)

type fake struct{}

func (fake) Execute(_ context.Context, d kernel.Dispatch) (string, error) {
	return "DEMO ONLY: " + d.TaskID + " produced simulated evidence; no files changed", nil
}
func main() {
	db := flag.String("db", "", "absolute path to a dedicated demo database (required)")
	flag.Parse()
	if *db == "" || !filepath.IsAbs(*db) {
		fmt.Fprintln(os.Stderr, "provide -db with an absolute demo database path")
		os.Exit(2)
	}
	if e := run(*db); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
func run(path string) error {
	s, e := kernel.Open(path)
	if e != nil {
		return e
	}
	defer s.Close()
	ctx := context.Background()
	r, e := s.Submit(ctx, "demo-v1", kernel.Plan{Objective: "DEMO: parallel implementation followed by review", Tasks: []kernel.TaskSpec{{ID: "backend", Prompt: "simulate backend implementation", Backend: "fake"}, {ID: "frontend", Prompt: "simulate frontend implementation", Backend: "fake"}, {ID: "review", Prompt: "simulate review after both finish", Backend: "fake", DependsOn: []string{"backend", "frontend"}}}})
	if e != nil {
		return e
	}
	for i := 0; i < 2; i++ {
		if e = s.Tick(ctx, 2, map[string]kernel.Backend{"fake": fake{}}); e != nil {
			return e
		}
	}
	tasks, e := s.Tasks(ctx, r)
	if e != nil {
		return e
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(tasks)
}
