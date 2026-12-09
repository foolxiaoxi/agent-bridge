package kernel

import (
	"context"
	"fmt"
	"sync"
	"time"
)

// Backend must return explicit completion; an ambiguous transport error is not a task failure.
type Backend interface {
	Execute(context.Context, Dispatch) (string, error)
}

// Tick runs ready work up to global capacity and then returns. Call again to advance dependent tasks.
// Backends run concurrently; callers own the scheduler loop and must not infer approvals from results.
func (s *Store) Tick(ctx context.Context, capacity int, backends map[string]Backend) error {
	if _, err := s.Schedule(ctx, capacity); err != nil {
		return err
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var failures []error
	record := func(e error) { mu.Lock(); defer mu.Unlock(); failures = append(failures, e) }
	for i := 0; i < capacity; i++ {
		d, e := s.Claim(ctx, time.Minute)
		if e != nil {
			record(e)
			break
		}
		if d == nil {
			break
		}
		wg.Add(1)
		go func(d Dispatch) {
			defer wg.Done()
			backend := backends[d.Backend]
			if backend == nil {
				if e := s.Finish(ctx, d, "failed", "backend unavailable: "+d.Backend); e != nil {
					record(e)
				}
				return
			}
			result, e := backend.Execute(ctx, d)
			if e != nil {
				record(fmt.Errorf("attempt %s outcome uncertain: %w", d.AttemptID, e))
				return
			}
			if e = s.Finish(ctx, d, "succeeded", result); e != nil {
				record(e)
			}
		}(*d)
	}
	wg.Wait()
	if len(failures) > 0 {
		return fmt.Errorf("execution errors: %v", failures)
	}
	return nil
}
