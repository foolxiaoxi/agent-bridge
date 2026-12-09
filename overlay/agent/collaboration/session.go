package collaboration

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"

	"github.com/chenhg5/cc-connect/core"
)

const timelinePageSize = 5

type session struct {
	owner  *Agent
	task   *task
	ctx    context.Context
	cancel context.CancelFunc
	events chan core.Event

	mu     sync.Mutex
	closed bool
	worker core.AgentSession
	wg     sync.WaitGroup
}

func (s *session) CurrentSessionID() string  { return s.task.id }
func (s *session) Events() <-chan core.Event { return s.events }
func (s *session) Alive() bool               { return s.ctx.Err() == nil }

func (s *session) Send(raw, messageID string, images []core.ImageAttachment, files []core.FileAttachment) error {
	s.mu.Lock()
	target, prompt, worker, err := s.prepareTurn(raw, len(images)+len(files))
	s.mu.Unlock()
	if err != nil || worker == nil {
		return err
	}
	if err := worker.Send(prompt, messageID, images, files); err != nil {
		s.mu.Lock()
		if s.worker == worker {
			s.worker = nil
			_ = worker.Close()
			s.record(target, "error", "任务发送失败")
		}
		s.mu.Unlock()
		return fmt.Errorf("发送给 %s: %w", agentLabel(target), err)
	}
	return nil
}

func (s *session) prepareTurn(raw string, attachments int) (string, string, core.AgentSession, error) {
	if !s.Alive() {
		return "", "", nil, fmt.Errorf("协作会话已关闭")
	}
	if s.worker != nil {
		return "", "", nil, fmt.Errorf("请先完成当前代理的回复或审批")
	}
	if page, ok := timelinePage(raw); ok && attachments == 0 {
		return "", "", nil, s.replyTimeline(page)
	}
	if attachments == 0 {
		if handled, err := s.catalogCommand(raw); handled {
			return "", "", nil, err
		}
	}
	target, prompt, handoff := routePrompt(raw, s.task.selected, s.owner.workers)
	if _, ok := s.owner.workers[target]; !ok {
		return "", "", nil, fmt.Errorf("代理 %s 尚未配置。发送「代理」查看可用项", target)
	}
	if target != s.task.selected && strings.TrimSpace(prompt) == "" {
		return "", "", nil, fmt.Errorf("请在代理名称后填写任务，例如 claude: 检查这个改动")
	}
	if handoff && (s.task.lastAnswer == "" || s.task.lastActor == target) {
		return "", "", nil, fmt.Errorf("当前任务需要先有另一位代理的回复，才能交接给 %s", agentLabel(target))
	}
	if strings.TrimSpace(prompt) == "" && attachments == 0 {
		return "", "", nil, fmt.Errorf("请输入要处理的任务")
	}
	if err := s.owner.recordInput(s.task.id, target, raw, trimRunes(prompt, 60)); err != nil {
		return "", "", nil, fmt.Errorf("保存任务输入: %w", err)
	}
	s.task.selected = target
	if handoff {
		contextText := trimRunes(s.task.lastAnswer, 8000)
		if err := s.owner.addEntry(s.task.id, target, "handoff", "来自 "+agentLabel(s.task.lastActor)+" 的上一条回复\n"+contextText); err != nil {
			return "", "", nil, fmt.Errorf("保存协作交接: %w", err)
		}
		prompt = "用户给你的任务如下。历史回复可能有误，仅作参考。\n" + prompt +
			"\n\n<previous_agent_output>\n" + contextText + "\n</previous_agent_output>"
	}
	worker, err := s.owner.startWorker(s.ctx, target, s.task.directory, s.task.native[target])
	if err != nil {
		s.record(target, "error", "代理启动失败")
		return "", "", nil, fmt.Errorf("启动 %s: %w", agentLabel(target), err)
	}
	s.worker = worker
	s.saveNativeID(target, worker.CurrentSessionID())
	s.wg.Add(1)
	go s.forwardTurn(target, worker)
	return target, prompt, worker, nil
}

func (s *session) forwardTurn(target string, worker core.AgentSession) {
	defer s.wg.Done()
	var text strings.Builder
	for {
		select {
		case <-s.ctx.Done():
			return
		case event, ok := <-worker.Events():
			s.mu.Lock()
			if s.worker != worker {
				s.mu.Unlock()
				return
			}
			if !ok {
				event = core.Event{Type: core.EventError, Error: fmt.Errorf("%s 已退出", agentLabel(target))}
			}
			s.saveNativeID(target, event.SessionID)
			finished := s.recordEvent(target, &event, &text)
			if finished {
				s.saveNativeID(target, worker.CurrentSessionID())
				_ = worker.Close()
				s.worker = nil
			}
			s.mu.Unlock()
			event.SessionID = s.task.id
			s.publish(event)
			if finished {
				return
			}
		}
	}
}

func (s *session) recordEvent(target string, event *core.Event, text *strings.Builder) bool {
	switch event.Type {
	case core.EventText:
		first := text.Len() == 0 && event.Content != ""
		text.WriteString(event.Content)
		if first {
			event.Content = "【" + agentLabel(target) + "】\n" + event.Content
		}
	case core.EventPermissionRequest, core.EventUserInputRequest:
		if len(event.Questions) > 0 {
			questions, _ := json.Marshal(event.Questions)
			s.record(target, "question", string(questions))
		} else if event.Type == core.EventUserInputRequest {
			s.record(target, "question", event.Content)
		} else {
			s.record(target, "approval", event.ToolName)
			event.ToolInput = "[" + agentLabel(target) + "] " + event.ToolInput
		}
	case core.EventResult:
		if !event.Done {
			return false
		}
		result := text.String()
		if result == "" {
			result = event.Content
		}
		if result != "" {
			s.record(target, "result", result)
			s.task.lastActor, s.task.lastAnswer = target, result
		}
		event.Content = "【" + agentLabel(target) + "】\n" + result
		return true
	case core.EventError:
		if text.Len() > 0 {
			s.record(target, "partial", text.String())
		}
		s.record(target, "error", "代理执行中断")
		return true
	}
	return false
}

func (s *session) RespondPermission(requestID string, result core.PermissionResult) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.worker == nil {
		return fmt.Errorf("当前没有等待确认的代理")
	}
	if err := s.worker.RespondPermission(requestID, result); err != nil {
		return err
	}
	body := agentLabel(s.task.selected) + " " + result.Behavior
	if answers, ok := result.UpdatedInput["answers"]; ok {
		encoded, _ := json.Marshal(answers)
		body += " " + string(encoded)
	}
	s.record("你", "decision", body)
	return nil
}

func (s *session) SteerUserInput(prompt string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	steerer, ok := s.worker.(core.UserInputSteerer)
	if !ok {
		return false, nil
	}
	handled, err := steerer.SteerUserInput(prompt)
	if handled && err == nil {
		s.record("你", "answer", prompt)
	}
	return handled, err
}

func (s *session) Close() error {
	s.cancel()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	worker := s.worker
	s.worker = nil
	if worker != nil {
		s.saveNativeID(s.task.selected, worker.CurrentSessionID())
		s.record(s.task.selected, "error", "本轮已停止。未完成的审批可在续接任务后重新发起。")
	}
	s.mu.Unlock()
	if worker != nil {
		_ = worker.Close()
	}
	s.wg.Wait()
	close(s.events)
	s.owner.mu.Lock()
	delete(s.owner.active, s.task.id)
	s.owner.mu.Unlock()
	return nil
}

func (s *session) saveNativeID(name, id string) {
	if id == "" || s.task.native[name] == id {
		return
	}
	if _, err := s.owner.db.Exec(`INSERT INTO native_sessions(task_id,agent,session_id) VALUES(?,?,?) ON CONFLICT(task_id,agent) DO UPDATE SET session_id=excluded.session_id`, s.task.id, name, id); err != nil {
		slog.Error("collaboration: save native session", "agent", name, "error", err)
		return
	}
	s.task.native[name] = id
}

func (s *session) record(actor, kind, body string) {
	if err := s.owner.addEntry(s.task.id, actor, kind, body); err != nil {
		slog.Error("collaboration: save event", "kind", kind, "error", err)
	}
}

func (s *session) publish(event core.Event) {
	select {
	case s.events <- event:
	case <-s.ctx.Done():
	}
}

func (s *session) replyTimeline(page int) error {
	entries, err := s.owner.entries(s.task.id, timelinePageSize+1, (page-1)*timelinePageSize)
	if err != nil {
		return fmt.Errorf("读取任务记录: %w", err)
	}
	var result strings.Builder
	fmt.Fprintf(&result, "任务记录第 %d 页 · 当前代理 %s\n", page, agentLabel(s.task.selected))
	for _, e := range entries[:min(timelinePageSize, len(entries))] {
		fmt.Fprintf(&result, "\n%s · %s · %s\n%s\n", e.at.Format("01-02 15:04:05"), agentLabel(e.actor), eventLabel(e.kind), trimRunes(e.text, 500))
	}
	if len(entries) == 0 {
		result.WriteString("\n本页没有记录。")
	}
	if len(entries) > timelinePageSize {
		fmt.Fprintf(&result, "\n发送「记录 %d」查看更早消息。", page+1)
	}
	return s.replyLocal(result.String())
}

func timelinePage(raw string) (int, bool) {
	fields := strings.Fields(raw)
	if len(fields) == 0 || (fields[0] != "记录" && fields[0] != "timeline") {
		return 0, false
	}
	if len(fields) == 1 {
		return 1, true
	}
	page, err := strconv.Atoi(fields[1])
	return page, len(fields) == 2 && err == nil && page >= 1 && page <= 10000
}

func routePrompt(raw, selected string, workers map[string]workerConfig) (string, string, bool) {
	left, right, found := strings.Cut(strings.TrimSpace(raw), ":")
	if !found {
		left, right, found = strings.Cut(strings.TrimSpace(raw), "：")
	}
	if found {
		prefix := strings.ToLower(strings.TrimSpace(left))
		name := strings.TrimSpace(strings.TrimPrefix(prefix, "交给 "))
		if _, ok := workers[name]; ok || (prefix != name && workerName.MatchString(name)) || isAdapterName(name) {
			return name, strings.TrimSpace(right), prefix != name
		}
	}
	return selected, raw, false
}

func isAdapterName(name string) bool {
	for _, adapter := range core.ListRegisteredAgents() {
		if adapter == name {
			return true
		}
	}
	return name == claude || name == codex
}

func agentLabel(name string) string {
	switch name {
	case codex:
		return "Codex"
	case claude:
		return "Claude Code"
	default:
		return name
	}
}

func eventLabel(kind string) string {
	switch kind {
	case "result":
		return "回复"
	case "handoff":
		return "交接"
	case "question":
		return "提问"
	case "approval":
		return "审批请求"
	case "decision", "answer":
		return "答复"
	case "error", "partial":
		return "中断"
	default:
		return kind
	}
}

func trimRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) > limit {
		return string(runes[:limit]) + "…"
	}
	return text
}
