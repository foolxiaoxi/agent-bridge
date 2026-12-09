package kernel

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func openTest(t *testing.T) *Store {
	t.Helper()
	s, e := Open(filepath.Join(t.TempDir(), "kernel.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { s.Close() })
	return s
}
func plan() Plan {
	return Plan{"build and review", []TaskSpec{{ID: "a", Prompt: "backend", Backend: "fake"}, {ID: "b", Prompt: "frontend", Backend: "fake"}, {ID: "review", Prompt: "review", Backend: "fake", DependsOn: []string{"a", "b"}}}}
}
func TestDAGAndReceipts(t *testing.T) {
	s := openTest(t)
	c := context.Background()
	p := plan()
	r, e := s.Submit(c, "one", p)
	if e != nil {
		t.Fatal(e)
	}
	again, e := s.Submit(c, "one", p)
	if e != nil || again != r {
		t.Fatal(again, e)
	}
	p.Objective = "changed"
	if _, e = s.Submit(c, "one", p); !errors.Is(e, ErrConflict) {
		t.Fatal(e)
	}
	n, e := s.Schedule(c, 2)
	if e != nil || n != 2 {
		t.Fatal(n, e)
	}
	for i := 0; i < 2; i++ {
		d, e := s.Claim(c, time.Minute)
		if e != nil || d == nil {
			t.Fatal(e)
		}
		if d.TaskID == "review" {
			t.Fatal("dependency ignored")
		}
		if e = s.Finish(c, *d, "succeeded", "verified"); e != nil {
			t.Fatal(e)
		}
		if e = s.Finish(c, *d, "succeeded", "verified"); e != nil {
			t.Fatal("idempotent completion", e)
		}
	}
	n, e = s.Schedule(c, 2)
	if e != nil || n != 1 {
		t.Fatal(n, e)
	}
	d, e := s.Claim(c, time.Minute)
	if e != nil || d.TaskID != "review" {
		t.Fatal(d, e)
	}
}
func TestRecoveryDoesNotReplayUnknownEffects(t *testing.T) {
	p := filepath.Join(t.TempDir(), "db.sqlite")
	s, e := Open(p)
	if e != nil {
		t.Fatal(e)
	}
	c := context.Background()
	_, e = s.Submit(c, "run", plan())
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.Schedule(c, 1); e != nil {
		t.Fatal(e)
	}
	d, e := s.Claim(c, time.Minute)
	if e != nil {
		t.Fatal(e)
	}
	s.Close()
	s, e = Open(p)
	if e != nil {
		t.Fatal(e)
	}
	defer s.Close()
	n, e := s.RecoverExpired(c, time.Now().Add(2*time.Minute))
	if e != nil || n != 1 {
		t.Fatal(n, e)
	}
	if e = s.Finish(c, *d, "succeeded", "late"); !errors.Is(e, ErrConflict) {
		t.Fatal("stale worker accepted", e)
	}
	next, e := s.Claim(c, time.Minute)
	if e != nil || next != nil {
		t.Fatal("replayed ambiguous effect", next, e)
	}
	n, e = s.Schedule(c, 1)
	if e != nil || n != 0 {
		t.Fatal("uncertainty did not consume capacity", n, e)
	}
}
func TestCycleRejectedAtomically(t *testing.T) {
	s := openTest(t)
	p := plan()
	p.Tasks[0].DependsOn = []string{"review"}
	if _, e := s.Submit(context.Background(), "bad", p); e == nil {
		t.Fatal("cycle accepted")
	}
	var n int
	if e := s.db.QueryRow(`SELECT count(*) FROM runs`).Scan(&n); e != nil || n != 0 {
		t.Fatal(n, e)
	}
}

type barrierBackend struct {
	started chan string
	release chan struct{}
}

func (b barrierBackend) Execute(ctx context.Context, d Dispatch) (string, error) {
	b.started <- d.TaskID
	select {
	case <-b.release:
		return "fake evidence", nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
func TestWorkersActuallyRunConcurrently(t *testing.T) {
	s := openTest(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	r, e := s.Submit(ctx, "parallel", plan())
	if e != nil {
		t.Fatal(e)
	}
	b := barrierBackend{make(chan string, 2), make(chan struct{})}
	done := make(chan error, 1)
	go func() { done <- s.Tick(ctx, 2, map[string]Backend{"fake": b}) }()
	for i := 0; i < 2; i++ {
		select {
		case <-b.started:
		case <-ctx.Done():
			t.Fatal("workers not concurrent")
		}
	}
	close(b.release)
	if e = <-done; e != nil {
		t.Fatal(e)
	}
	tasks, e := s.Tasks(ctx, r)
	if e != nil {
		t.Fatal(e)
	}
	for _, x := range tasks {
		if x.ID == "review" && x.State != "pending" {
			t.Fatal("review ran early")
		}
		if x.ID != "review" && x.State != "succeeded" {
			t.Fatal(x)
		}
	}
}
